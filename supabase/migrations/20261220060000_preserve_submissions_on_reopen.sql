BEGIN;

-- Reopening a competitor changes only the scoring window, not existing scores.
CREATE OR REPLACE FUNCTION public.manage_competitor(
  p_actor uuid,
  p_action text,
  p_data jsonb,
  p_development boolean DEFAULT false
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  old_data jsonb;
  target uuid;
  old_position integer;
  new_position integer;
  old_division text;
  target_division text;
  target_status text;
  next_target uuid;
  expected_judges integer;
  technical_judges integer;
  performance_judges integer;
BEGIN
  PERFORM pg_advisory_xact_lock(2026);
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = p_actor AND active AND role = 'organizer'
  ) THEN
    RAISE EXCEPTION 'Organizer required';
  END IF;

  target := (p_data->>'id')::uuid;
  SELECT to_jsonb(c) INTO old_data FROM public.competitors c WHERE id = target;

  IF p_action = 'activate' THEN
    SELECT status, division INTO target_status, target_division
    FROM public.competitors WHERE id = target AND NOT archived;
    IF target_status IS NULL THEN RAISE EXCEPTION 'Competitor unavailable'; END IF;
    IF target_status = 'upcoming' THEN
      SELECT id INTO next_target
      FROM public.competitors
      WHERE status = 'upcoming' AND NOT archived AND division = target_division
      ORDER BY position, id
      LIMIT 1;
      IF target <> next_target THEN
        RAISE EXCEPTION 'Competitors must be activated in their division order';
      END IF;
    ELSIF target_status = 'locked' AND NOT EXISTS (
      SELECT 1 FROM public.scoring_windows WHERE competitor_id = target
    ) THEN
      RAISE EXCEPTION 'Only a competitor with an existing scoring window can be reopened';
    END IF;

    SELECT
      count(*) FILTER (WHERE expected),
      count(*) FILTER (WHERE expected AND scoring_type = 'technical'),
      count(*) FILTER (WHERE expected AND scoring_type = 'performance')
    INTO expected_judges, technical_judges, performance_judges
    FROM public.competitor_judges WHERE competitor_id = target;
    IF expected_judges NOT BETWEEN 2 AND 10
      OR technical_judges < 1
      OR performance_judges < 1 THEN
      RAISE EXCEPTION 'This competitor has an invalid finalized judge roster; it must contain 2–10 judges, including Technical and Performance';
    END IF;

    UPDATE public.scoring_windows SET closed_at = clock_timestamp() WHERE closed_at IS NULL;
    UPDATE public.competitors SET status = 'locked' WHERE status = 'active';
    UPDATE public.competitors SET status = 'active' WHERE id = target AND NOT archived;
    INSERT INTO public.scoring_windows(competitor_id) VALUES (target);
    INSERT INTO public.submissions(
      competitor_id, user_id, historical_user_id, judge_name_snapshot,
      judge_role_snapshot, slot, scoring_type
    )
    SELECT target, cj.user_id, cj.user_id, cj.display_name, cj.role_snapshot,
      cj.roster_order, cj.scoring_type
    FROM public.competitor_judges cj
    JOIN public.profiles p ON p.id = cj.user_id AND p.active AND NOT p.archived
    WHERE cj.competitor_id = target AND cj.expected
    ON CONFLICT (competitor_id, user_id) DO NOTHING;

  ELSIF p_action = 'save' THEN
    IF p_data->>'status' = 'active' AND coalesce(old_data->>'status', '') <> 'active' THEN
      RAISE EXCEPTION 'Use the division activation control to activate a competitor';
    END IF;
    target_division := p_data->>'division';
    IF target IS NULL AND (
      (SELECT count(*) FROM public.division_judges
        WHERE division = coalesce(target_division, '')) NOT BETWEEN 2 AND 10
      OR NOT EXISTS (SELECT 1 FROM public.division_judges
        WHERE division = coalesce(target_division, '') AND scoring_type = 'technical')
      OR NOT EXISTS (SELECT 1 FROM public.division_judges
        WHERE division = coalesce(target_division, '') AND scoring_type = 'performance')
    ) THEN
      RAISE EXCEPTION 'Finalize a valid 2–10 judge division roster, including Technical and Performance, before adding a competitor';
    END IF;
    IF old_data->>'division' IS DISTINCT FROM target_division
      AND EXISTS (SELECT 1 FROM public.competitor_judges WHERE competitor_id = target) THEN
      RAISE EXCEPTION 'A division cannot be changed after its official judge roster is snapshotted';
    END IF;

    old_position := (old_data->>'position')::integer;
    old_division := old_data->>'division';
    new_position := (p_data->>'position')::integer;
    IF old_position IS NULL THEN
      UPDATE public.competitors SET position = position + 1
      WHERE division = target_division AND position >= new_position;
    ELSIF old_division IS DISTINCT FROM target_division THEN
      UPDATE public.competitors SET position = position - 1
      WHERE division = old_division AND position > old_position;
      UPDATE public.competitors SET position = position + 1
      WHERE division = target_division AND position >= new_position;
    ELSIF new_position < old_position THEN
      UPDATE public.competitors SET position = position + 1
      WHERE division = target_division AND position >= new_position AND position < old_position;
    ELSIF new_position > old_position THEN
      UPDATE public.competitors SET position = position - 1
      WHERE division = target_division AND position > old_position AND position <= new_position;
    END IF;

    INSERT INTO public.competitors(id, name, division, position, status, dq, archived)
    VALUES (
      coalesce(target, gen_random_uuid()), p_data->>'name', target_division,
      new_position, coalesce(p_data->>'status', 'upcoming'),
      coalesce((p_data->>'dq')::boolean, false),
      coalesce((p_data->>'archived')::boolean, false)
    )
    ON CONFLICT (id) DO UPDATE SET
      name = excluded.name, division = excluded.division,
      position = excluded.position, status = excluded.status,
      dq = excluded.dq, archived = excluded.archived
    RETURNING id INTO target;

  ELSIF p_action = 'lock' THEN
    UPDATE public.competitors SET status = 'locked' WHERE id = target;
    UPDATE public.scoring_windows SET closed_at = clock_timestamp()
    WHERE competitor_id = target AND closed_at IS NULL;
  ELSE
    RAISE EXCEPTION 'Unknown roster action';
  END IF;

  INSERT INTO public.audit(user_id, competitor_id, action, prior, next)
  VALUES (p_actor, target, p_action, old_data,
    (SELECT to_jsonb(c) FROM public.competitors c WHERE id = target));
END;
$$;

-- A judge may explicitly unsubmit only their own score in the current authorized window.
CREATE OR REPLACE FUNCTION public.apply_official_score(
  p_user uuid, p_slot integer, p_id uuid, p_competitor uuid, p_version integer,
  p_kind text, p_payload jsonb, p_window_revision uuid, p_window_token uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  saved public.submissions;
  c public.competitors;
  account public.profiles;
  judge public.competitor_judges;
  w public.scoring_windows;
  before_data jsonb;
  patch jsonb;
  patch_index integer;
  patch_index_number numeric;
  patch_value numeric;
  patched_indexes integer[] := ARRAY[]::integer[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_competitor::text, 0));
  IF EXISTS (
    SELECT 1 FROM public.operations
    WHERE id = p_id AND historical_user_id = p_user
  ) THEN
    SELECT * INTO saved FROM public.submissions
    WHERE competitor_id = p_competitor AND historical_user_id = p_user;
    RETURN jsonb_build_object('duplicate', true, 'version', coalesce(saved.version, 0));
  END IF;

  SELECT * INTO account FROM public.profiles
  WHERE id = p_user AND active AND NOT archived;
  IF account.id IS NULL THEN RAISE EXCEPTION 'Account is inactive or was deleted'; END IF;

  SELECT * INTO c FROM public.competitors WHERE id = p_competitor FOR UPDATE;
  IF c.id IS NULL OR c.archived THEN RAISE EXCEPTION 'Competitor unavailable'; END IF;

  SELECT * INTO judge FROM public.competitor_judges
  WHERE competitor_id = p_competitor AND user_id = p_user AND expected;
  IF judge.user_id IS NULL THEN RAISE EXCEPTION 'You are not assigned to this competitor division'; END IF;
  IF p_kind IN ('put_event', 'delete_event', 'team_score') AND judge.scoring_type <> 'technical' THEN
    RAISE EXCEPTION 'Technical Judge assignment required';
  END IF;
  IF p_kind = 'performance' AND judge.scoring_type <> 'performance' THEN
    RAISE EXCEPTION 'Performance Judge assignment required';
  END IF;

  SELECT * INTO w FROM public.scoring_windows
  WHERE revision = p_window_revision AND competitor_id = p_competitor;
  IF w.revision IS NULL OR p_window_token IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.scoring_window_tokens t
    WHERE t.token = p_window_token AND t.revision = w.revision
      AND t.competitor_id = p_competitor AND t.user_id = p_user
  ) THEN
    RAISE EXCEPTION 'Scoring window authorization is missing or invalid. Keep this action queued and reconnect to reconcile it.';
  END IF;

  -- A browser/device timestamp cannot prove when an offline edit occurred.
  -- Accept queued work only under the currently open server-side window.
  IF c.status <> 'active' OR w.closed_at IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM public.scoring_windows current_window
    WHERE current_window.competitor_id = p_competitor
      AND current_window.revision = w.revision
      AND current_window.closed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Scoring window closed. This offline work remains saved on this device. Ask the Organizer to reopen this competitor, then explicitly reconcile the saved work.';
  END IF;

  SELECT * INTO saved FROM public.submissions
  WHERE competitor_id = p_competitor AND historical_user_id = p_user
  FOR UPDATE;
  IF saved.id IS NULL THEN
    INSERT INTO public.submissions(
      competitor_id, user_id, historical_user_id, judge_name_snapshot,
      judge_role_snapshot, slot, scoring_type
    ) VALUES (
      p_competitor, p_user, p_user, judge.display_name,
      judge.role_snapshot, judge.roster_order, judge.scoring_type
    ) RETURNING * INTO saved;
  END IF;
  IF saved.scoring_type IS DISTINCT FROM judge.scoring_type THEN
    RAISE EXCEPTION 'Saved submission scoring group does not match the official roster';
  END IF;
  IF saved.version <> p_version THEN RAISE EXCEPTION 'Version conflict: reload server copy before retrying'; END IF;
  IF saved.finished AND p_kind <> 'unsubmit' THEN
    RAISE EXCEPTION 'Submission is already submitted; unsubmit it while the competitor is active before editing';
  END IF;
  IF p_kind = 'unsubmit' AND (NOT saved.finished OR p_payload IS DISTINCT FROM '{}'::jsonb) THEN
    RAISE EXCEPTION 'Only an existing submitted score can be unsubmitted';
  END IF;
  IF p_kind = 'finish' AND (p_payload->>'finished')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Use the unsubmit operation to reopen your own submitted score';
  END IF;

  before_data := to_jsonb(saved);
  IF p_kind = 'put_event' THEN
    saved.events := (
      SELECT coalesce(jsonb_agg(value ORDER BY ord), '[]'::jsonb)
      FROM jsonb_array_elements(saved.events) WITH ORDINALITY AS x(value, ord)
      WHERE value->>'id' <> p_payload->>'id'
    ) || jsonb_build_array(
      p_payload || jsonb_build_object(
        'at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      )
    );
  ELSIF p_kind = 'delete_event' THEN
    saved.events := (
      SELECT coalesce(jsonb_agg(value ORDER BY ord), '[]'::jsonb)
      FROM jsonb_array_elements(saved.events) WITH ORDINALITY AS x(value, ord)
      WHERE value->>'id' <> p_payload->>'id'
    );
  ELSIF p_kind = 'team_score' THEN
    IF c.scoring_format <> 'team' THEN RAISE EXCEPTION 'Team Technical division required'; END IF;
    saved.team_score := p_payload;
  ELSIF p_kind = 'performance' THEN
    IF jsonb_typeof(p_payload->'patches') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Performance score patch must contain 1–6 category updates';
    END IF;
    IF jsonb_array_length(p_payload->'patches') NOT BETWEEN 1 AND 6 THEN
      RAISE EXCEPTION 'Performance score patch must contain 1–6 category updates';
    END IF;
    IF jsonb_typeof(saved.performance) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Saved Performance score has an invalid six-category structure; no values were changed';
    END IF;
    IF jsonb_array_length(saved.performance) <> 6 THEN
      RAISE EXCEPTION 'Saved Performance score has an invalid six-category structure; no values were changed';
    END IF;
    FOR patch IN SELECT value FROM jsonb_array_elements(p_payload->'patches') LOOP
      IF jsonb_typeof(patch) IS DISTINCT FROM 'object'
        OR jsonb_typeof(patch->'index') IS DISTINCT FROM 'number'
        OR jsonb_typeof(patch->'value') IS DISTINCT FROM 'number' THEN
        RAISE EXCEPTION 'Each Performance patch requires a numeric category index and score';
      END IF;
      patch_index_number := (patch->>'index')::numeric;
      patch_value := (patch->>'value')::numeric;
      IF patch_index_number <> trunc(patch_index_number)
        OR patch_index_number NOT BETWEEN 0 AND 5
        OR patch_value NOT BETWEEN 0 AND 5
        OR patch_value * 2 <> trunc(patch_value * 2) THEN
        RAISE EXCEPTION 'Performance patch values must use category indexes 0–5 and scores 0–5 in 0.5 increments';
      END IF;
      patch_index := patch_index_number::integer;
      IF patch_index = ANY(patched_indexes) THEN
        RAISE EXCEPTION 'Performance patch contains a duplicate category index';
      END IF;
      patched_indexes := array_append(patched_indexes, patch_index);
      saved.performance := jsonb_set(
        saved.performance,
        ARRAY[patch_index::text],
        to_jsonb(patch_value),
        false
      );
    END LOOP;
  ELSIF p_kind = 'unsubmit' THEN
    saved.finished := false;
  ELSIF p_kind = 'finish' THEN
    saved.finished := true;
  ELSIF p_kind = 'dq' THEN
    saved.dq := (p_payload->>'dq')::boolean;
  ELSE
    RAISE EXCEPTION 'Invalid operation';
  END IF;

  IF p_kind <> 'unsubmit' THEN
    saved.events := (
      SELECT coalesce(jsonb_agg(value ORDER BY value->>'at'), '[]'::jsonb)
      FROM jsonb_array_elements(saved.events)
    );
  END IF;
  UPDATE public.submissions
  SET events = saved.events,
      performance = saved.performance,
      team_score = saved.team_score,
      finished = saved.finished,
      dq = saved.dq,
      version = version + 1,
      submitted_at = CASE WHEN p_kind = 'unsubmit' THEN NULL WHEN saved.finished THEN coalesce(submitted_at, now()) ELSE submitted_at END,
      updated_at = now()
  WHERE id = saved.id;

  INSERT INTO public.operations(id, user_id, historical_user_id, competitor_id)
  VALUES (p_id, p_user, p_user, p_competitor);
  INSERT INTO public.audit(user_id, competitor_id, action, prior, next)
  VALUES (
    p_user, p_competitor, p_kind, before_data,
    (SELECT to_jsonb(s) FROM public.submissions s WHERE s.id = saved.id)
  );
  RETURN jsonb_build_object('ok', true, 'version', saved.version + 1);
END;
$$;

REVOKE ALL ON FUNCTION public.manage_competitor(uuid,text,jsonb,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.manage_competitor(uuid,text,jsonb,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.apply_official_score(uuid,integer,uuid,uuid,integer,text,jsonb,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
