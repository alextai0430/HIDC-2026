BEGIN;
CREATE TABLE public.performance_handbook (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.performance_handbook ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.performance_handbook FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.performance_handbook TO service_role;

-- Initial content transcribed from the Performance Judge Guide, gid 398159103.
INSERT INTO public.performance_handbook (id, content) VALUES (true, $handbook$
{
  "scale": "Each of the six categories is scored from 0 to 5 in 0.5 increments. Maximum raw total: 30.",
  "guidance": "Apply the same scoring standard across all divisions. Lower divisions may naturally earn lower scores. Do not consider equipment or LEDs; outfit and attire may be considered.",
  "criteria": [
    {"name":"Control","definition":"Body control and stability.","notes":["Start at 5.","Most competitors score 4–5."],"examples":[{"description":"Competitor falls three times.","points":"0"},{"description":"Competitor occasionally wobbles.","points":"3"},{"description":"Competitor maintains intentional body positioning throughout.","points":"5"}]},
    {"name":"Style","definition":"Style, based on the judge’s preference.","notes":["Assign the score after the routine."],"examples":[{"description":"Performance lacks interest.","points":"0"}]},
    {"name":"Space Usage","definition":"Intentional use of the performance space.","notes":["Start at 0.","A score of 5 is uncommon."],"examples":[{"description":"Remains stationary throughout.","points":"0"},{"description":"Uses half of the stage.","points":"3"},{"description":"Uses most of the stage.","points":"5"},{"description":"Moves only forward and backward.","points":"2"},{"description":"Moves only left and right.","points":"2"},{"description":"Moves out of bounds.","points":"-1"}]},
    {"name":"Choreography","definition":"Alignment of the routine with music.","notes":["Start at 0.","Poses on musical beats or transitions.","A score of 5 is uncommon, particularly in lower divisions."],"examples":[{"description":"Ignores the music entirely.","points":"0"},{"description":"Matches the major musical beats.","points":"3.5"},{"description":"Consistently matches beats and transitions throughout.","points":"5"}]},
    {"name":"Construction","definition":"Composition of diabolo categories within the routine.","notes":["Start at 0.","Includes posing.","Most competitors score 5."],"examples":[{"description":"Alternates 2D, 1D, 2D, and 1D.","points":"1"},{"description":"Uses only one category.","points":"2"},{"description":"Uses more than one category.","points":"3.5"},{"description":"Includes transitions.","points":"≥+0.5"}]},
    {"name":"Showmanship","definition":"Audience engagement and presentation.","notes":["Start at 0.","Maintains professionalism during recovery.","A score of 5 is uncommon, particularly in lower divisions."],"examples":[{"description":"Forces the audience to clap.","points":"≥-1.5"},{"description":"Displays a negative expression.","points":"≥-1"},{"description":"Focuses solely on the routine without engaging the audience.","points":"0"}]}
  ]
}
$handbook$::jsonb);
COMMIT;
