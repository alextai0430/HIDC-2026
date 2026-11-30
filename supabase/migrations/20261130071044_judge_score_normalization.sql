BEGIN;

ALTER TABLE public.divisions ADD COLUMN scoring_format text NOT NULL DEFAULT 'solo' CHECK (scoring_format IN ('solo','team'));
ALTER TABLE public.competitors ADD COLUMN scoring_format text NOT NULL DEFAULT 'solo' CHECK (scoring_format IN ('solo','team'));

-- Historical trick-based scores retain their original Solo rules. A new format
-- is chosen explicitly, never inferred from a division name.
CREATE FUNCTION public.freeze_division_format() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF NEW.scoring_format IS DISTINCT FROM OLD.scoring_format AND EXISTS (
    SELECT 1 FROM public.competitors WHERE division=OLD.name
  ) THEN RAISE EXCEPTION 'Scoring format is frozen once competitors exist'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER freeze_division_format BEFORE UPDATE OF scoring_format ON public.divisions
FOR EACH ROW EXECUTE FUNCTION public.freeze_division_format();
CREATE FUNCTION public.snapshot_division_format() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.division IS DISTINCT FROM OLD.division OR NEW.scoring_format IS DISTINCT FROM OLD.scoring_format THEN
      RAISE EXCEPTION 'Competitor division and scoring format are frozen';
    END IF;
  ELSE
    SELECT scoring_format INTO NEW.scoring_format FROM public.divisions WHERE name=NEW.division;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER snapshot_division_format BEFORE INSERT OR UPDATE OF division,scoring_format ON public.competitors
FOR EACH ROW EXECUTE FUNCTION public.snapshot_division_format();
REVOKE ALL ON FUNCTION public.freeze_division_format(), public.snapshot_division_format() FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.create_division_with_roster(p_actor uuid,p_division text,p_assignments jsonb,p_scoring_format text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF p_scoring_format IS NULL OR p_scoring_format NOT IN ('solo','team') THEN RAISE EXCEPTION 'Choose Solo or Team'; END IF;
  PERFORM public.create_division_with_roster(p_actor,p_division,p_assignments);
  UPDATE public.divisions SET scoring_format=p_scoring_format WHERE name=btrim(p_division);
END $$;
REVOKE ALL ON FUNCTION public.create_division_with_roster(uuid,text,jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_division_with_roster(uuid,text,jsonb,text) TO service_role;

ALTER TABLE public.submissions ADD COLUMN team_score jsonb, ADD COLUMN score_maximum numeric CHECK(score_maximum>0);
ALTER TABLE public.practice_submissions ADD COLUMN team_score jsonb, ADD COLUMN score_maximum numeric CHECK(score_maximum>0);

-- The existing six-category rubric has a fixed maximum of 30. Historical
-- rows retain their raw records and use 30 as the read-time fallback.
CREATE FUNCTION public.validate_submission_format() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE fmt text; score jsonb; d jsonb;
BEGIN
  SELECT scoring_format INTO fmt FROM public.competitors WHERE id=NEW.competitor_id;
  IF NEW.scoring_type='performance' THEN
    IF NEW.team_score IS NOT NULL THEN RAISE EXCEPTION 'Team Technical score requires a Technical assignment'; END IF;
    NEW.score_maximum:=30;
  ELSIF fmt='team' THEN
    score:=NEW.team_score;
    IF jsonb_array_length(NEW.events)<>0 THEN RAISE EXCEPTION 'Team Technical uses the Team score form'; END IF;
    IF score IS NULL THEN
      IF NEW.finished AND NOT NEW.dq THEN RAISE EXCEPTION 'Save a Team Technical score and maximum before submitting'; END IF;
      NEW.score_maximum:=NULL;
    ELSE
      IF jsonb_typeof(score) IS DISTINCT FROM 'object'
         OR jsonb_typeof(score->'difficulty') IS DISTINCT FROM 'number'
         OR jsonb_typeof(score->'maximum') IS DISTINCT FROM 'number'
         OR jsonb_typeof(score->'execution') IS DISTINCT FROM 'string'
         OR score->>'execution' NOT IN ('E0','E-1','E-2','E-3','E-4')
         OR jsonb_typeof(score->'deductions') IS DISTINCT FROM 'array'
         OR jsonb_typeof(score->'notes') IS DISTINCT FROM 'string'
         OR length(score->>'notes')>4000
         OR (score->>'maximum')::numeric<=0
         OR (score->>'difficulty')::numeric NOT BETWEEN 0 AND (score->>'maximum')::numeric
      THEN RAISE EXCEPTION 'Invalid Team Technical score or maximum'; END IF;
      FOR d IN SELECT value FROM jsonb_array_elements(score->'deductions') LOOP
        IF jsonb_typeof(d) IS DISTINCT FROM 'string' OR d#>>'{}' NOT IN ('Unintentional Drop','Tangle','Time Violation','Other Rule Violation') THEN
          RAISE EXCEPTION 'Invalid Team deduction';
        END IF;
      END LOOP;
      NEW.score_maximum:=(score->>'maximum')::numeric;
    END IF;
  ELSE
    IF NEW.team_score IS NOT NULL THEN RAISE EXCEPTION 'Solo Technical uses trick scoring'; END IF;
    NEW.score_maximum:=NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_submission_format BEFORE INSERT OR UPDATE OF events,team_score,score_maximum,finished,dq ON public.submissions
FOR EACH ROW EXECUTE FUNCTION public.validate_submission_format();
CREATE TRIGGER validate_practice_submission_format BEFORE INSERT OR UPDATE OF events,team_score,score_maximum,finished,dq ON public.practice_submissions
FOR EACH ROW EXECUTE FUNCTION public.validate_submission_format();
REVOKE ALL ON FUNCTION public.validate_submission_format() FROM PUBLIC, anon, authenticated;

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
  IF saved.finished THEN RAISE EXCEPTION 'Submission is already submitted; ask the Organizer to reopen the competitor'; END IF;
  IF p_kind = 'finish' AND (p_payload->>'finished')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Only an Organizer can reopen a submitted score';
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
  ELSIF p_kind = 'finish' THEN
    saved.finished := true;
  ELSIF p_kind = 'dq' THEN
    saved.dq := (p_payload->>'dq')::boolean;
  ELSE
    RAISE EXCEPTION 'Invalid operation';
  END IF;

  saved.events := (
    SELECT coalesce(jsonb_agg(value ORDER BY value->>'at'), '[]'::jsonb)
    FROM jsonb_array_elements(saved.events)
  );
  UPDATE public.submissions
  SET events = saved.events,
      performance = saved.performance,
      team_score = saved.team_score,
      finished = saved.finished,
      dq = saved.dq,
      version = version + 1,
      submitted_at = CASE WHEN saved.finished THEN coalesce(submitted_at, now()) ELSE submitted_at END,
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

CREATE OR REPLACE FUNCTION public.apply_practice_score(p_user uuid,p_id uuid,p_competitor uuid,p_version integer,p_kind text,p_payload jsonb,p_revision uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE m public.competition_mode; s public.practice_submissions; a public.division_judges; c public.competitors; p public.profiles; patch jsonb;
BEGIN
  SELECT * INTO m FROM public.competition_mode WHERE id FOR SHARE;
  IF NOT m.practice OR m.revision <> p_revision THEN RAISE EXCEPTION 'Practice session changed; refresh before scoring'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('practice:' || p_competitor::text,0));
  SELECT * INTO p FROM public.profiles WHERE id=p_user AND active AND NOT archived;
  SELECT * INTO c FROM public.competitors WHERE id=p_competitor AND NOT archived;
  SELECT * INTO a FROM public.division_judges WHERE division=c.division AND user_id=p_user;
  IF p.id IS NULL OR c.id IS NULL OR a.user_id IS NULL THEN RAISE EXCEPTION 'Practice assignment required'; END IF;
  IF (p.role::text NOT IN ('organizer','server_admin') AND p.role::text <> a.scoring_type || '_judge') THEN RAISE EXCEPTION 'Practice scoring role mismatch'; END IF;
  IF p_kind IN ('put_event','delete_event','team_score') AND a.scoring_type <> 'technical' OR p_kind='performance' AND a.scoring_type <> 'performance' THEN RAISE EXCEPTION 'Practice scoring role mismatch'; END IF;
  SELECT * INTO s FROM public.practice_submissions WHERE competitor_id=p_competitor AND user_id=p_user FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.practice_operations WHERE id=p_id AND submission_id=s.id) THEN RETURN jsonb_build_object('version',s.version,'duplicate',true); END IF;
  IF s.id IS NULL THEN
    INSERT INTO public.practice_submissions(competitor_id,user_id,slot,scoring_type) VALUES(p_competitor,p_user,a.slot,a.scoring_type) RETURNING * INTO s;
  END IF;
  IF s.version <> p_version OR s.scoring_type <> a.scoring_type THEN RAISE EXCEPTION 'Practice score version conflict'; END IF;
  IF p_kind='put_event' THEN
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(s.events) e WHERE e->>'id'=p_payload->>'id') THEN
      SELECT jsonb_agg(CASE WHEN e->>'id'=p_payload->>'id' THEN p_payload ELSE e END ORDER BY ord) INTO s.events FROM jsonb_array_elements(s.events) WITH ORDINALITY x(e,ord);
    ELSE s.events := s.events || jsonb_build_array(p_payload); END IF;
  ELSIF p_kind='delete_event' THEN
    SELECT coalesce(jsonb_agg(e ORDER BY ord),'[]') INTO s.events FROM jsonb_array_elements(s.events) WITH ORDINALITY x(e,ord) WHERE e->>'id'<>p_payload->>'id';
  ELSIF p_kind='team_score' THEN
    IF c.scoring_format <> 'team' THEN RAISE EXCEPTION 'Team Technical division required'; END IF;
    s.team_score := p_payload;
  ELSIF p_kind='performance' THEN
    FOR patch IN SELECT value FROM jsonb_array_elements(p_payload->'patches') LOOP
      s.performance := jsonb_set(s.performance, ARRAY[patch->>'index'], patch->'value', false);
    END LOOP;
  ELSIF p_kind='dq' THEN s.dq := (p_payload->>'dq')::boolean;
  ELSIF p_kind <> 'finish' THEN RAISE EXCEPTION 'Invalid practice operation';
  END IF;
  UPDATE public.practice_submissions SET events=s.events,performance=s.performance,team_score=s.team_score,dq=s.dq,finished=(p_kind='finish'),submitted_at=CASE WHEN p_kind='finish' THEN now() ELSE NULL END,version=s.version+1,updated_at=now() WHERE id=s.id;
  INSERT INTO public.practice_operations(id,submission_id) VALUES(p_id,s.id);
  RETURN jsonb_build_object('version',s.version+1);
END $$;

REVOKE ALL ON FUNCTION public.apply_official_score(uuid,integer,uuid,uuid,integer,text,jsonb,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.apply_practice_score(uuid,uuid,uuid,integer,text,jsonb,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_practice_score(uuid,uuid,uuid,integer,text,jsonb,uuid) TO service_role;
COMMIT;
