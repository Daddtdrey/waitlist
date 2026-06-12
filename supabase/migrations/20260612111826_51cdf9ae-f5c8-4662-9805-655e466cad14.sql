CREATE TABLE public.participants (
  code text PRIMARY KEY,
  wallet text UNIQUE,
  substack_opened boolean NOT NULL DEFAULT false,
  minted boolean NOT NULL DEFAULT false,
  minted_at timestamptz,
  referred_by text REFERENCES public.participants(code) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX participants_referred_by_idx ON public.participants(referred_by);

GRANT SELECT ON public.participants TO anon;
GRANT SELECT ON public.participants TO authenticated;
GRANT ALL ON public.participants TO service_role;

ALTER TABLE public.participants ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Public read participants"
  ON public.participants FOR SELECT
  USING (true);