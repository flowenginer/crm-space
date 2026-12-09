alter table public.zernio_configs add column if not exists send_token text not null default encode(extensions.gen_random_bytes(24), 'hex');
comment on column public.zernio_configs.send_token is 'Token que automações externas (n8n) mandam no header x-oficial-token para usar whatsapp-oficial-envio';
