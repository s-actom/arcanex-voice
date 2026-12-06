-- De onde vieram as ligações recebidas por cada linha por registro: endereço canônico → a última
-- ligação dele (`at`, ISO 8601) e quantas chegaram (`calls`). Quem grava é só o processo de voz, a
-- cada ligação que entra na Stasis por essa linha; ficam os endereços dos últimos 30 dias, no máximo
-- 32. O painel mostra a lista na tela Linha e só zera a coluna quando muda o `host` ou o modo da
-- linha. Nada é preenchido para trás, e nada muda no que a central aceita.
alter table trunks add column inbound_seen jsonb not null default '{}'::jsonb;
