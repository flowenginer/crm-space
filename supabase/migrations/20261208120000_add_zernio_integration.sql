-- Integração WhatsApp oficial via Zernio.
-- O canal fica em whatsapp_channels (type 'official') com uma linha em
-- cloudapi_configs cujo phone_number_id é 'zernio:<accountId>'. Os dados do
-- Zernio (chave de API, conta e webhook) ficam aqui, só para as edge functions.

CREATE TABLE IF NOT EXISTS public.zernio_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  channel_id uuid NOT NULL REFERENCES public.whatsapp_channels(id) ON DELETE CASCADE,
  api_key text NOT NULL,
  account_id text NOT NULL,
  account_name text,
  phone text,
  webhook_id text,
  webhook_secret text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_id)
);

CREATE INDEX IF NOT EXISTS zernio_configs_account_idx ON public.zernio_configs (account_id) WHERE is_active;

-- Conversa do Zernio (conversationId) por canal e número, para responder sem buscar de novo.
CREATE TABLE IF NOT EXISTS public.zernio_conversations (
  channel_id uuid NOT NULL REFERENCES public.whatsapp_channels(id) ON DELETE CASCADE,
  phone text NOT NULL,
  zernio_conversation_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, phone)
);

-- Só as edge functions (service role) leem e gravam: a chave de API não vai para o navegador.
ALTER TABLE public.zernio_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.zernio_conversations ENABLE ROW LEVEL SECURITY;
