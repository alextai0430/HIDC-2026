BEGIN;

CREATE OR REPLACE FUNCTION public.manage_judge_assignments(p_actor uuid,p_division text,p_assignments jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE n integer; before_roster jsonb; upcoming_ids uuid[];
BEGIN
  PERFORM pg_advisory_xact_lock(2026);
  IF NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_actor AND active AND role='organizer') THEN RAISE EXCEPTION 'Organizer required'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.divisions WHERE name=p_division) THEN RAISE EXCEPTION 'Division unavailable'; END IF;
  IF jsonb_typeof(p_assignments) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Assignments must be a list'; END IF;
  n:=jsonb_array_length(p_assignments);
  IF n<2 OR n>10 THEN RAISE EXCEPTION 'Assign between two and ten judges'; END IF;
  IF (SELECT count(DISTINCT value->>'user_id') FROM jsonb_array_elements(p_assignments))<>n
     OR (SELECT count(DISTINCT (value->>'slot')::integer) FROM jsonb_array_elements(p_assignments))<>n
     OR (SELECT min((value->>'slot')::integer) FROM jsonb_array_elements(p_assignments))<>1
     OR (SELECT max((value->>'slot')::integer) FROM jsonb_array_elements(p_assignments))<>n THEN
    RAISE EXCEPTION 'Choose a different judge for each assignment';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_assignments) WHERE value->>'scoring_type'='technical')
     OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_assignments) WHERE value->>'scoring_type'='performance') THEN
    RAISE EXCEPTION 'Assign at least one Technical Judge and one Performance Judge';
  END IF;
  IF EXISTS(
    SELECT 1 FROM jsonb_array_elements(p_assignments) a
    LEFT JOIN public.profiles p ON p.id=(a.value->>'user_id')::uuid
    WHERE p.id IS NULL OR NOT p.active OR p.archived
      OR a.value->>'scoring_type' IS NULL OR a.value->>'scoring_type' NOT IN ('technical','performance')
      OR (p.role='technical_judge' AND a.value->>'scoring_type'<>'technical')
      OR (p.role='performance_judge' AND a.value->>'scoring_type'<>'performance')
      OR p.role NOT IN ('technical_judge','performance_judge','organizer')
  ) THEN RAISE EXCEPTION 'Select active accounts whose role matches the scoring group'; END IF;
  SELECT coalesce(jsonb_agg(to_jsonb(dj) ORDER BY dj.slot),'[]'::jsonb) INTO before_roster
    FROM public.division_judges dj WHERE division=p_division;
  -- Only competitors that have never opened an official scoring window or
  -- acquired an official submission get a new snapshot. Original scores,
  -- windows and attribution remain intact even after a judge is replaced.
  SELECT coalesce(array_agg(c.id),'{}'::uuid[]) INTO upcoming_ids
    FROM public.competitors c WHERE c.division=p_division AND c.status='upcoming' AND NOT c.archived
      AND NOT EXISTS(SELECT 1 FROM public.scoring_windows w WHERE w.competitor_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM public.submissions s WHERE s.competitor_id=c.id);
  DELETE FROM public.division_judges WHERE division=p_division;
  INSERT INTO public.division_judges(division,slot,user_id,scoring_type)
    SELECT p_division,(a.value->>'slot')::integer,(a.value->>'user_id')::uuid,a.value->>'scoring_type'
    FROM jsonb_array_elements(p_assignments) a;
  DELETE FROM public.competitor_judges WHERE competitor_id=ANY(upcoming_ids);
  INSERT INTO public.competitor_judges(competitor_id,user_id,scoring_type,roster_order,display_name,role_snapshot)
    SELECT c.id,dj.user_id,dj.scoring_type,dj.slot,p.name,p.role
    FROM unnest(upcoming_ids) c(id) CROSS JOIN public.division_judges dj
    JOIN public.profiles p ON p.id=dj.user_id WHERE dj.division=p_division;
  INSERT INTO public.audit(user_id,action,prior,next) VALUES(p_actor,'judge_assignments',
    jsonb_build_object('division',p_division,'assignments',before_roster),
    jsonb_build_object('division',p_division,'assignments',p_assignments,'updated_competitors',upcoming_ids));
END;
$$;
REVOKE ALL ON FUNCTION public.manage_judge_assignments(uuid,text,jsonb) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.manage_judge_assignments(uuid,text,jsonb) TO service_role;
COMMIT;
