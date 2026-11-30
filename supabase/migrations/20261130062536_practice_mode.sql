BEGIN;
CREATE TABLE public.competition_mode (
  id boolean PRIMARY KEY DEFAULT true CHECK(id),
  practice boolean NOT NULL DEFAULT false,
  revision uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO public.competition_mode(id) VALUES(true);
CREATE TABLE public.practice_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  competitor_id uuid NOT NULL REFERENCES public.competitors(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  slot integer NOT NULL CHECK(slot BETWEEN 1 AND 10),
  scoring_type text NOT NULL CHECK(scoring_type IN ('technical','performance')),
  events jsonb NOT NULL DEFAULT '[]',
  performance jsonb NOT NULL DEFAULT '[0,0,0,0,0,0]',
  finished boolean NOT NULL DEFAULT false,
  dq boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 0,
  submitted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(competitor_id,user_id)
);
CREATE TABLE public.practice_operations (
  id uuid PRIMARY KEY,
  submission_id uuid NOT NULL REFERENCES public.practice_submissions(id) ON DELETE CASCADE
);
CREATE TABLE public.practice_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  competitor_id uuid REFERENCES public.competitors(id) ON DELETE CASCADE,
  division text REFERENCES public.divisions(name) ON DELETE CASCADE,
  note text NOT NULL CHECK(length(trim(note)) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.competition_mode ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.practice_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.practice_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.practice_feedback ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.competition_mode, public.practice_submissions, public.practice_operations, public.practice_feedback FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.competition_mode, public.practice_submissions, public.practice_operations, public.practice_feedback TO service_role;
CREATE TRIGGER practice_mode_signal AFTER UPDATE ON public.competition_mode FOR EACH STATEMENT EXECUTE FUNCTION public.signal_change();
CREATE TRIGGER practice_score_signal AFTER INSERT OR UPDATE OR DELETE ON public.practice_submissions FOR EACH STATEMENT EXECUTE FUNCTION public.signal_change();
CREATE TRIGGER practice_feedback_signal AFTER INSERT OR UPDATE OR DELETE ON public.practice_feedback FOR EACH STATEMENT EXECUTE FUNCTION public.signal_change();

-- Serialize mode changes with official and practice score writes.
ALTER FUNCTION public.apply_score(uuid,integer,uuid,uuid,integer,text,jsonb,uuid,uuid) RENAME TO apply_official_score;
CREATE FUNCTION public.apply_score(p_user uuid,p_slot integer,p_id uuid,p_competitor uuid,p_version integer,p_kind text,p_payload jsonb,p_window_revision uuid,p_window_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF (SELECT practice FROM public.competition_mode WHERE id FOR SHARE) THEN
    RAISE EXCEPTION 'Practice Mode is active. Official scoring is paused.';
  END IF;
  RETURN public.apply_official_score(p_user,p_slot,p_id,p_competitor,p_version,p_kind,p_payload,p_window_revision,p_window_token);
END $$;
REVOKE ALL ON FUNCTION public.apply_official_score(uuid,integer,uuid,uuid,integer,text,jsonb,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.apply_score(uuid,integer,uuid,uuid,integer,text,jsonb,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_score(uuid,integer,uuid,uuid,integer,text,jsonb,uuid,uuid) TO service_role;

CREATE FUNCTION public.apply_practice_score(p_user uuid,p_id uuid,p_competitor uuid,p_version integer,p_kind text,p_payload jsonb,p_revision uuid)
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
  IF p_kind IN ('put_event','delete_event') AND a.scoring_type <> 'technical' OR p_kind='performance' AND a.scoring_type <> 'performance' THEN RAISE EXCEPTION 'Practice scoring role mismatch'; END IF;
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
  ELSIF p_kind='performance' THEN
    FOR patch IN SELECT value FROM jsonb_array_elements(p_payload->'patches') LOOP
      s.performance := jsonb_set(s.performance, ARRAY[patch->>'index'], patch->'value', false);
    END LOOP;
  ELSIF p_kind='dq' THEN s.dq := (p_payload->>'dq')::boolean;
  ELSIF p_kind <> 'finish' THEN RAISE EXCEPTION 'Invalid practice operation';
  END IF;
  UPDATE public.practice_submissions SET events=s.events,performance=s.performance,dq=s.dq,finished=(p_kind='finish'),submitted_at=CASE WHEN p_kind='finish' THEN now() ELSE NULL END,version=s.version+1,updated_at=now() WHERE id=s.id;
  INSERT INTO public.practice_operations(id,submission_id) VALUES(p_id,s.id);
  RETURN jsonb_build_object('version',s.version+1);
END $$;
REVOKE ALL ON FUNCTION public.apply_practice_score(uuid,uuid,uuid,integer,text,jsonb,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_practice_score(uuid,uuid,uuid,integer,text,jsonb,uuid) TO service_role;
COMMIT;
