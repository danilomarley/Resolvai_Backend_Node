begin;

alter table public.pedidos add column if not exists recebeu_proposta boolean not null default false;

update public.pedidos p set recebeu_proposta = true
 where not p.recebeu_proposta
   and exists (select 1 from public.propostas pr where pr.id_pedido = p.id);

create or replace function public.marcar_pedido_com_proposta()
returns trigger language plpgsql set search_path = '' as $$
begin
  update public.pedidos set recebeu_proposta = true
   where id = new.id_pedido and not recebeu_proposta;
  return new;
end;
$$;

drop trigger if exists marcar_pedido_com_proposta on public.propostas;
create trigger marcar_pedido_com_proposta after insert on public.propostas
for each row execute function public.marcar_pedido_com_proposta();

commit;
