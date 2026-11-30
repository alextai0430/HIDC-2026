BEGIN;
CREATE TABLE public.judge_notes (
  competitor_id uuid NOT NULL REFERENCES public.competitors(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  practice boolean NOT NULL,
  scoring_type text NOT NULL CHECK(scoring_type IN ('technical','performance')),
  roster_order integer NOT NULL CHECK(roster_order BETWEEN 1 AND 10),
  note text NOT NULL CHECK(length(note)<=8000),
  revision integer NOT NULL DEFAULT 1,
  PRIMARY KEY(competitor_id,user_id,practice)
);
ALTER TABLE public.judge_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.judge_notes FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.judge_notes TO service_role;

-- Notes have no score or submission dependency and can be edited after locking.
-- The actor's identity and judge number are resolved on the server.
CREATE FUNCTION public.save_judge_note(
  p_user uuid,p_competitor uuid,p_practice boolean,p_mode_revision uuid,p_note text,p_expected_revision integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE m public.competition_mode; c public.competitors; p public.profiles;
        assigned_type text; assigned_order integer; saved public.judge_notes;
BEGIN
  SELECT * INTO m FROM public.competition_mode WHERE id FOR SHARE;
  IF m.practice IS DISTINCT FROM p_practice OR m.revision IS DISTINCT FROM p_mode_revision THEN
    RAISE EXCEPTION 'Scoring mode changed; refresh before saving notes';
  END IF;
  SELECT * INTO p FROM public.profiles WHERE id=p_user AND active AND NOT archived;
  SELECT * INTO c FROM public.competitors WHERE id=p_competitor AND NOT archived;
  IF p.id IS NULL OR c.id IS NULL OR p.role::text NOT IN ('technical_judge','performance_judge') THEN
    RAISE EXCEPTION 'Assigned judge access required';
  END IF;
  IF p_practice THEN
    SELECT scoring_type,slot INTO assigned_type,assigned_order FROM public.division_judges WHERE division=c.division AND user_id=p_user;
  ELSE
    SELECT scoring_type,roster_order INTO assigned_type,assigned_order FROM public.competitor_judges
    WHERE competitor_id=c.id AND user_id=p_user AND expected;
    IF c.status<>'active' AND NOT EXISTS (SELECT 1 FROM public.submissions WHERE competitor_id=c.id AND user_id=p_user)
      AND NOT EXISTS (SELECT 1 FROM public.judge_notes WHERE competitor_id=c.id AND user_id=p_user AND NOT practice) THEN
      RAISE EXCEPTION 'Competitor is not available to this judge';
    END IF;
  END IF;
  IF assigned_type IS NULL OR p.role::text<>assigned_type || '_judge' THEN RAISE EXCEPTION 'Assigned judge access required'; END IF;
  IF p_note IS NULL OR length(p_note)>8000 OR p_expected_revision IS NULL OR p_expected_revision<0 THEN RAISE EXCEPTION 'Invalid note'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('note:'||c.id::text||':'||p_user::text||':'||p_practice::text,0));
  SELECT * INTO saved FROM public.judge_notes WHERE competitor_id=c.id AND user_id=p_user AND practice=p_practice;
  -- Retrying the identical save after losing a response is harmless.
  IF saved.note IS NOT DISTINCT FROM p_note THEN RETURN to_jsonb(saved); END IF;
  IF coalesce(saved.revision,0)<>p_expected_revision THEN RAISE EXCEPTION 'Notes changed in another session. Reload the saved note before retrying'; END IF;
  INSERT INTO public.judge_notes(competitor_id,user_id,practice,scoring_type,roster_order,note,revision)
  VALUES(c.id,p_user,p_practice,assigned_type,assigned_order,p_note,1)
  ON CONFLICT(competitor_id,user_id,practice) DO UPDATE SET note=excluded.note,revision=public.judge_notes.revision+1
  RETURNING * INTO saved;
  RETURN to_jsonb(saved);
END $$;
REVOKE ALL ON FUNCTION public.save_judge_note(uuid,uuid,boolean,uuid,text,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_judge_note(uuid,uuid,boolean,uuid,text,integer) TO service_role;
COMMIT;
