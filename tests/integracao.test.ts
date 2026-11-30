import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import type { FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { criarVerificadorDeToken } from '../src/api/authentication.js';
import { ServicoIndisponivelException } from '../src/application/errors.js';
import { AssistentePedidoService } from '../src/application/services/assistente-pedido-service.js';
import { AuthService } from '../src/application/services/auth-service.js';
import { FornecedorService } from '../src/application/services/fornecedor-service.js';
import { EspecialidadeQueries } from '../src/infrastructure/repositories/especialidade-queries.js';
import { FornecedorRepository } from '../src/infrastructure/repositories/fornecedor-repository.js';
import { OportunidadeQueries } from '../src/infrastructure/repositories/oportunidade-queries.js';
import { PropostaFornecedorService } from '../src/application/services/proposta-fornecedor-service.js';
import { PropostaFornecedorRepository } from '../src/infrastructure/repositories/proposta-fornecedor-repository.js';
import { AvaliacaoService } from '../src/application/services/avaliacao-service.js';
import { AvaliacaoRepository } from '../src/infrastructure/repositories/avaliacao-repository.js';
import { FotoPedidoService } from '../src/application/services/foto-pedido-service.js';
import { ContratoService } from '../src/application/services/contrato-service.js';
import { PagamentoService } from '../src/application/services/pagamento-service.js';
import { PagamentoRepository } from '../src/infrastructure/repositories/pagamento-repository.js';
import { chavePublicaAbacatePay } from '../src/domain/pagamento.js';
import { ContratoRepository } from '../src/infrastructure/repositories/contrato-repository.js';
import { PedidoService } from '../src/application/services/pedido-service.js';
import { PropostaService } from '../src/application/services/proposta-service.js';
import { PrestadorService } from '../src/application/services/prestador-service.js';
import { PropostaPrestadorService } from '../src/application/services/proposta-prestador-service.js';
import { UserService } from '../src/application/services/user-service.js';
import { createDatabase, type Database } from '../src/infrastructure/database.js';
import { ContatoRepository } from '../src/infrastructure/repositories/contato-repository.js';
import { EnderecoRepository } from '../src/infrastructure/repositories/endereco-repository.js';
import { PedidoQueries } from '../src/infrastructure/repositories/pedido-queries.js';
import { PedidoRepository } from '../src/infrastructure/repositories/pedido-repository.js';
import { PropostaRepository } from '../src/infrastructure/repositories/proposta-repository.js';
import { PrestadorRepository } from '../src/infrastructure/repositories/prestador-repository.js';
import { PropostaPrestadorRepository } from '../src/infrastructure/repositories/proposta-prestador-repository.js';
import { UserRepository } from '../src/infrastructure/repositories/user-repository.js';
import { FakeArmazenamento, FakeAssistente, FakeGatewayPagamento, FakeSupabase } from './fakes.js';

// PostgreSQL real (PGlite, em memória) com os mesmos scripts de db/scripts, acessado pelo driver pg da API.
const issuer = 'https://projeto-teste.supabase.co/auth/v1';
const segredo = 'segredo-de-teste-com-tamanho-suficiente-para-hs256';

const ids = {
  cliente: '10000000-0000-4000-8000-000000000001',
  outroCliente: '10000000-0000-4000-8000-000000000002',
  prestador: '10000000-0000-4000-8000-000000000003',
  prestadora: '10000000-0000-4000-8000-000000000005',
  admin: '10000000-0000-4000-8000-000000000004'
};

const pedido = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;

async function portaLivre(): Promise<number> {
  return new Promise((resolve, reject) => {
    const servidor = createServer();
    servidor.once('error', reject);
    servidor.listen(0, '127.0.0.1', () => {
      const endereco = servidor.address();
      servidor.close(() => resolve(typeof endereco === 'object' && endereco ? endereco.port : 0));
    });
  });
}

const token = (sub: string, email = 'novo@teste.com') =>
  new SignJWT({ email, role: 'authenticated' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience('authenticated')
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(segredo));

describe('Integração com PostgreSQL', () => {
  let pglite: PGlite;
  let servidor: PGLiteSocketServer;
  let database: Database;
  let app: FastifyInstance;
  const supabase = new FakeSupabase();
  const armazenamento = new FakeArmazenamento();
  const assistente = new FakeAssistente();
  const gateway = new FakeGatewayPagamento();
  const segredoWebhook = 'segredo-do-webhook-de-teste-com-mais-de-32-caracteres';

  const chamar = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, sub: string, payload?: unknown, email?: string) =>
    app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${await token(sub, email)}` } });

  beforeAll(async () => {
    pglite = await PGlite.create({ extensions: { citext, pgcrypto } });

    // O Supabase já traz o schema storage; aqui basta o mínimo que o script 012 usa.
    await pglite.exec(`
      create role anon;
      create role authenticated;
      create schema if not exists storage;
      create table if not exists storage.buckets (
        id text primary key, name text not null, public boolean, file_size_limit bigint, allowed_mime_types text[]
      );
    `);

    const pasta = join(import.meta.dirname, '..', 'db', 'scripts');
    for (const arquivo of readdirSync(pasta).filter(nome => nome.endsWith('.sql')).sort()) {
      await pglite.exec(readFileSync(join(pasta, arquivo), 'utf8'));
    }
    await pglite.exec(readFileSync(join(import.meta.dirname, '..', 'supabase', 'migrations', '20261109014627_reconcile_fornecedor_prestador.sql'), 'utf8'));

    await pglite.exec(`
      insert into users (id, name, email, role, cpf) values
        ('${ids.cliente}', 'Maria Cliente', 'maria@teste.com', 'Cliente', '11111111111'),
        ('${ids.outroCliente}', 'João Cliente', 'joao@teste.com', 'Cliente', null),
        ('${ids.prestador}', 'Pedro Prestador', 'pedro@teste.com', 'Prestador', '22222222222'),
        ('${ids.prestadora}', 'Paula Prestadora', 'paula@teste.com', 'Prestador', '80000000001'),
        ('${ids.admin}', 'Ana Admin', 'ana@teste.com', 'Admin', null);

      insert into pedidos (id, id_cliente, escopo, status, data_criacao, data_atualizacao) values
        ('${pedido(1)}', '${ids.cliente}', '{"titulo":"Infiltração na laje","categoria":"Impermeabilização","descricao":"Umidade após chuva","localizacao":"Aldeota, Fortaleza","extra":1}', 'aberto', now() - interval '1 day', null),
        ('${pedido(2)}', '${ids.cliente}', '{"categoria":"Hidráulica"}', 'em_andamento', now() - interval '2 days', now() - interval '1 day'),
        ('${pedido(3)}', '${ids.cliente}', null, 'concluido', now() - interval '10 days', null),
        ('${pedido(4)}', '${ids.cliente}', '{"titulo":"   "}', 'cancelado', now() - interval '20 days', null),
        ('${pedido(5)}', '${ids.cliente}', '{"titulo":"Mesma data A"}', 'aberto', now() - interval '30 days', null),
        ('${pedido(6)}', '${ids.cliente}', '{"titulo":"Mesma data B"}', 'aberto', now() - interval '30 days', null),
        ('${pedido(7)}', '${ids.outroCliente}', '{"titulo":"De outro cliente"}', 'aberto', now(), null);

      update pedidos set data_criacao = (select data_criacao from pedidos where id = '${pedido(5)}') where id = '${pedido(6)}';

      insert into fotos_pedido (id, id_pedido, foto, descricao) values
        ('30000000-0000-4000-8000-000000000001', '${pedido(1)}', 'https://exemplo.com/a.jpg', 'Mancha'),
        ('30000000-0000-4000-8000-000000000002', '${pedido(1)}', 'pedidos/b.jpg', null);

      insert into propostas (id, id_pedido, id_prestador, status, valor, prazo, descricao, garantia) values
        ('40000000-0000-4000-8000-000000000001', '${pedido(1)}', '${ids.prestador}', 'enviada', 900.00, '5 dias', null, null),
        ('40000000-0000-4000-8000-000000000002', '${pedido(1)}', '${ids.prestadora}', 'visualizada', 500.50, null, 'Mais barata', '90 dias'),
        ('40000000-0000-4000-8000-000000000003', '${pedido(2)}', '${ids.prestador}', 'escolhida', 1100.50, '3 dias', null, null),
        ('40000000-0000-4000-8000-000000000004', '${pedido(2)}', '${ids.prestadora}', 'enviada', 700.00, null, null, null);
    `);

    const porta = await portaLivre();
    servidor = new PGLiteSocketServer({ db: pglite, port: porta, host: '127.0.0.1' });
    await servidor.start();

    database = createDatabase({
      connectionString: `postgresql://postgres:postgres@127.0.0.1:${porta}/postgres`,
      ssl: false,
      commandTimeoutSeconds: 10,
      maxConnections: 1
    });

    const users = new UserRepository(database);
    const fornecedores = new FornecedorRepository(database);
    const especialidades = new EspecialidadeQueries(database);
    const fornecedorService = new FornecedorService(users, fornecedores, especialidades, supabase, new OportunidadeQueries(database));
    app = await buildApp({
      logger: process.env.DEBUG_LOG ? { level: 'error' } : false,
      dependencias: {
        avaliacaoService: new AvaliacaoService(new AvaliacaoRepository(database)),
        userRepository: users,
        authService: new AuthService(users, supabase, fornecedores),
        fornecedorService,
        especialidadeQueries: especialidades,
        propostaFornecedorService: new PropostaFornecedorService(fornecedorService, new PropostaFornecedorRepository(database), armazenamento),
        userService: new UserService(users, new EnderecoRepository(database), new ContatoRepository(database), supabase),
        pedidoService: new PedidoService(new PedidoQueries(database), new PedidoRepository(database), users),
        contratoService: new ContratoService(new ContratoRepository(database)),
        pagamentoService: new PagamentoService(new PagamentoRepository(database), gateway, segredoWebhook),
        propostaService: new PropostaService(new PropostaRepository(database), new PedidoQueries(database)),
        prestadorService: new PrestadorService(new PrestadorRepository(database), users, fornecedores),
        propostaPrestadorService: new PropostaPrestadorService(new PropostaPrestadorRepository(database), fornecedorService, armazenamento),
        fotoPedidoService: new FotoPedidoService(armazenamento, users),
        assistentePedidoService: new AssistentePedidoService(assistente),
        verificarToken: criarVerificadorDeToken({ authIssuer: issuer, audience: 'authenticated', jwtSecret: segredo })
      }
    });
  });

  afterAll(async () => {
    await app?.close();
    await database?.close();
    await servidor?.stop();
    await pglite?.close();
  });

  it('Home: contadores, propostas e 5 pedidos recentes', async () => {
    const resposta = await chamar('GET', '/api/v1/home/summary', ids.cliente);
    expect(resposta.statusCode).toBe(200);
    const corpo = resposta.json();

    expect(corpo.orders).toEqual({
      total: 6,
      pending: 3,
      inProgress: 1,
      completed: 1,
      cancelled: 1,
      active: 4,
      createdLast7Days: 2
    });
    expect(corpo.proposals).toEqual({ total: 4, awaitingDecision: 2, unviewed: 1 });
    expect(corpo.recentOrders.map((p: { id: string }) => p.id)).toEqual([pedido(1), pedido(2), pedido(3), pedido(4), pedido(6)]);

    const [primeiro, segundo, terceiro, quarto] = corpo.recentOrders;
    expect(primeiro).toMatchObject({
      title: 'Infiltração na laje',
      category: 'Impermeabilização',
      location: 'Aldeota, Fortaleza',
      status: 'Pending',
      proposalsCount: 2
    });
    expect(primeiro).not.toHaveProperty('updatedAt');
    expect(primeiro).not.toHaveProperty('chosenProposalValue');
    expect(segundo).toMatchObject({ title: 'Hidráulica', status: 'InProgress', chosenProposalValue: 1100.5 });
    expect(typeof segundo.updatedAt).toBe('string');
    expect(terceiro).toMatchObject({ title: 'Pedido', status: 'Completed', proposalsCount: 0 });
    expect(terceiro).not.toHaveProperty('category');
    expect(terceiro).not.toHaveProperty('location');
    expect(quarto).toMatchObject({ title: 'Pedido', status: 'Cancelled' });
  });

  it('CPF pode repetir entre papeis e permanece unico dentro do mesmo papel', async () => {
    const users = new UserRepository(database);
    expect(await users.existsByCpf('22222222222', ids.outroCliente, 'Cliente')).toBe(false);
    expect(await users.existsByCpf('22222222222', ids.outroCliente, 'Prestador')).toBe(true);
  });

  describe('fornecedores', () => {
    const pf = { name: 'Profissional Teste', email: 'profissional@teste.com', password: 'SenhaForte123', tipoPessoa: 'PF',
      nomeExibicao: 'Profissional', cpf: '529.982.247-25', telefone: '(85) 99999-1234', cidadeAtuacao: 'Fortaleza',
      ufAtuacao: 'ce', raioAtendimentoKm: 20, bio: 'Serviços', registroProfissional: 'REG-1', especialidades: ['pintura', 'eletrica', 'pintura'] };
    const pj = { ...pf, tipoPessoa: 'PJ', cpf: null, cnpj: '11.222.333/0001-81', email: 'empresa@teste.com' };
    let profissionalId: string;
    let cadastroIp = 0;
    const cadastrar = (payload: object) => app.inject({ method: 'POST', url: '/api/v1/auth/register-provider', payload, remoteAddress: `192.0.2.${++cadastroIp}` });

    it('lista especialidades ativas publicamente', async () => {
      const resposta = await app.inject({ method: 'GET', url: '/api/v1/especialidades' });
      expect(resposta.statusCode).toBe(200);
      expect(resposta.json()).toContainEqual({ codigo: 'eletrica', nome: 'Elétrica' });
      await database.query("insert into especialidades(codigo,nome,is_active) values ('inativa','Inativa',false)");
      expect((await app.inject({ method: 'GET', url: '/api/v1/especialidades' })).json().some((e: { codigo: string }) => e.codigo === 'inativa')).toBe(false);
    });

    it('cadastra PF, persiste todas as tabelas e agrega os dados no GET', async () => {
      profissionalId = randomUUID();
      supabase.novoUsuario = { id: profissionalId, email: pf.email };
      const resposta = await cadastrar(pf);
      expect(resposta.statusCode).toBe(201);
      expect(resposta.headers['cache-control']).toBe('no-store');
      expect(resposta.json()).toMatchObject({ idUsuario: profissionalId, name: pf.name, email: pf.email, cpf: '52998224725',
        tipoPessoa: 'PF', telefone: '85999991234', ufAtuacao: 'CE', especialidades: ['eletrica', 'pintura'], bio: 'Serviços' });
      const leitura = await chamar('GET', '/api/v1/fornecedores/me', profissionalId);
      expect(leitura.statusCode).toBe(200);
      expect(leitura.headers['cache-control']).toBe('no-store');
      expect(leitura.json()).toEqual(resposta.json());
      expect((await database.query('select * from contatos where id_usuario=$1 and principal=true', [profissionalId]))).toHaveLength(1);
    });

    it('recusa duplicidade de email, CPF Prestador e CNPJ; CPF Cliente pode repetir', async () => {
      expect((await cadastrar(pf)).statusCode).toBe(409);
      expect((await cadastrar({ ...pf, email: 'outra@teste.com' })).statusCode).toBe(409);
      await database.query("insert into users (id,name,email,role,cpf) values ($1,'Cliente','cpfcliente@teste.com','Cliente','12345678909')", [randomUUID()]);
      supabase.novoUsuario = { id: randomUUID(), email: 'mesmocpf@teste.com' };
      expect((await cadastrar({ ...pf, email: 'mesmocpf@teste.com', cpf: '12345678909' })).statusCode).toBe(201);
      supabase.novoUsuario = { id: randomUUID(), email: pj.email };
      const empresa = await cadastrar(pj);
      expect(empresa.statusCode).toBe(201);
      expect(empresa.json()).not.toHaveProperty('cpf');
      expect(empresa.json()).toMatchObject({ tipoPessoa: 'PJ', cnpj: '11222333000181' });
      const finalizarComoCliente = await chamar('POST', '/api/v1/users/me/complete-registration', empresa.json().idUsuario, {
        name: 'Empresa', cpf: '98765432100',
        endereco: { logradouro: 'Rua Teste', numero: '1', bairro: 'Centro', cidade: 'Fortaleza', estado: 'CE', cep: '60000000' },
        contato: { tipo: 'telefone', valor: '85999990000' }
      });
      expect(finalizarComoCliente.statusCode).toBe(403);
      expect((await chamar('GET', '/api/v1/fornecedores/me', empresa.json().idUsuario)).json()).not.toHaveProperty('cpf');
      expect((await cadastrar({ ...pj, email: 'outraempresa@teste.com' })).statusCode).toBe(409);
    });

    it.each([
      { cpf: '11111111111' }, { cpf: '52998224724' }, { cnpj: '11222333000181' }, { telefone: 'abc85999991234' },
      { ufAtuacao: 'XX' }, { raioAtendimentoKm: 0 }, { raioAtendimentoKm: 201 }, { especialidades: [] },
      { especialidades: ['nao_existe'] }, { especialidades: ['inativa'] }, { tipoPessoa: 'PJ', cnpj: '11222333000180', cpf: null },
      { tipoPessoa: 'PJ', cnpj: '11222333000181', cpf: '52998224725' }
    ])('valida os dados antes do signup: %j', async extra => {
      expect((await cadastrar({ ...pf, email: 'invalido@teste.com', ...extra })).statusCode).toBe(400);
    });

    it('protege o perfil com 401, 403 e 404 sem autorizar por email', async () => {
      expect((await app.inject({ method: 'GET', url: '/api/v1/fornecedores/me' })).statusCode).toBe(401);
      expect((await chamar('GET', '/api/v1/fornecedores/me', ids.cliente)).statusCode).toBe(403);
      expect((await chamar('GET', '/api/v1/fornecedores/me', ids.prestador)).statusCode).toBe(404);
      expect((await chamar('GET', '/api/v1/fornecedores/me', randomUUID(), undefined, pf.email)).statusCode).toBe(401);
    });

    it('PATCH persiste todos os editaveis e recusa alteracao de documentos/tipo/email', async () => {
      const payload = { name: 'Novo Nome', nomeExibicao: 'Exibição Nova', telefone: '8533334444', cidadeAtuacao: 'Caucaia',
        ufAtuacao: 'CE', raioAtendimentoKm: 45, bio: null, registroProfissional: null, especialidades: ['hidraulica'] };
      const resposta = await chamar('PATCH', '/api/v1/fornecedores/me', profissionalId, payload);
      expect(resposta.statusCode).toBe(200);
      expect(resposta.json()).toMatchObject({ ...payload, cpf: '52998224725', email: pf.email, tipoPessoa: 'PF', updatedAt: expect.any(String) });
      expect((await chamar('GET', '/api/v1/fornecedores/me', profissionalId)).json()).toEqual(resposta.json());
      for (const proibido of [{ email: 'novo@teste.com' }, { cpf: '12345678909' }, { cnpj: '11222333000181' }, { tipoPessoa: 'PJ' }]) {
        expect((await chamar('PATCH', '/api/v1/fornecedores/me', profissionalId, { ...payload, ...proibido })).statusCode).toBe(400);
      }
      const invalido = await chamar('PATCH', '/api/v1/fornecedores/me', profissionalId, { ...payload, name: 'Nao gravar', especialidades: ['inativa'] });
      expect(invalido.statusCode).toBe(400);
      expect((await chamar('GET', '/api/v1/fornecedores/me', profissionalId)).json().name).toBe('Novo Nome');
    });

    it('Prestador nao contorna as regras de telefone pelo PATCH generico de Cliente', async () => {
      const resposta = await chamar('PATCH', '/api/v1/users/me/profile', profissionalId, { contato: { tipo: 'whatsapp', valor: 'telefone invalido' } });
      expect(resposta.statusCode).toBe(403);
      expect((await chamar('GET', '/api/v1/fornecedores/me', profissionalId)).json().telefone).toBe('8533334444');
    });

    it('rollback no cadastro deixa Auth intacto e permite retomar com o mesmo UUID', async () => {
      const id = randomUUID();
      supabase.novoUsuario = { id, email: 'retomada@teste.com' };
      await database.query(`create function falha_contato_teste() returns trigger language plpgsql as $$ begin
        if new.valor='85900000000' then raise exception 'falha local simulada'; end if; return new; end $$`);
      await database.query('create trigger falha_contato_teste before insert on contatos for each row execute function falha_contato_teste()');
      const payload = { ...pj, email: 'retomada@teste.com', cnpj: '12.ABC.345/01DE-35', telefone: '85900000000' };
      const falha = await cadastrar(payload);
      expect(falha.statusCode).toBe(503);
      expect(await database.query('select * from users where id=$1', [id])).toHaveLength(0);
      expect(await database.query('select * from fornecedores where id_usuario=$1', [id])).toHaveLength(0);
      await database.query('drop trigger falha_contato_teste on contatos');
      await database.query('drop function falha_contato_teste()');
      expect((await cadastrar(payload)).statusCode).toBe(201);
      expect(await database.query('select * from users where id=$1', [id])).toHaveLength(1);
      supabase.novoUsuario = undefined;
    });

    it('falha tardia no PATCH desfaz nome, perfil, telefone e especialidades', async () => {
      const anterior = (await chamar('GET', '/api/v1/fornecedores/me', profissionalId)).json();
      await database.query(`create function falha_edicao_teste() returns trigger language plpgsql as $$ begin
        if new.valor='85911111111' then raise exception 'falha local simulada'; end if; return new; end $$`);
      await database.query('create trigger falha_edicao_teste before update on contatos for each row execute function falha_edicao_teste()');
      try {
        const resposta = await chamar('PATCH', '/api/v1/fornecedores/me', profissionalId, {
          name: 'Nome que deve voltar', nomeExibicao: 'Exibição que deve voltar', telefone: '85911111111',
          cidadeAtuacao: 'Fortaleza', ufAtuacao: 'CE', raioAtendimentoKm: 50, especialidades: ['pintura']
        });
        expect(resposta.statusCode).toBe(500);
        expect(resposta.json().detail).not.toContain('falha local simulada');
        expect((await chamar('GET', '/api/v1/fornecedores/me', profissionalId)).json()).toEqual(anterior);
      } finally {
        await database.query('drop trigger falha_edicao_teste on contatos');
        await database.query('drop function falha_edicao_teste()');
      }
    });

    it('login-provider indica ativação pendente e refresh genérico preserva o contrato existente', async () => {
      const session = (id: string) => ({ accessToken: 'access', tokenType: 'bearer', refreshToken: 'rotated', expiresAtUtc: new Date(), user: { id, email: pf.email } });
      supabase.session = session(ids.cliente);
      const login = () => app.inject({ method: 'POST', url: '/api/v1/auth/login-provider', payload: { email: pf.email, password: pf.password } });
      expect((await login()).json()).toMatchObject({ user: { role: 'Cliente' }, providerProfileStatus: 'pending' });
      supabase.session = session(ids.prestador);
      expect((await login()).json()).toMatchObject({ user: { role: 'Prestador' }, providerProfileStatus: 'pending' });
      supabase.session = session(profissionalId);
      const logado = await login();
      expect(logado.statusCode).toBe(200);
      expect(logado.json().user).toMatchObject({ id: profissionalId, role: 'Prestador' });
      const refresh = () => app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken: 'refresh' } });
      expect((await refresh()).json()).toMatchObject({ accessToken: 'access', refreshToken: 'rotated' });
      supabase.session = session(randomUUID());
      expect((await refresh()).statusCode).toBe(401);
      await database.query('update users set is_active=false where id=$1', [profissionalId]);
      supabase.session = session(profissionalId);
      expect((await login()).statusCode).toBe(401);
      expect((await refresh()).statusCode).toBe(401);
      expect((await chamar('GET', '/api/v1/fornecedores/me', profissionalId)).statusCode).toBe(401);
    });
  });

  it('Home de outro cliente só conta os próprios pedidos', async () => {
    const corpo = (await chamar('GET', '/api/v1/home/summary', ids.outroCliente)).json();
    expect(corpo.orders.total).toBe(1);
    expect(corpo.proposals.total).toBe(0);
  });

  it('lista paginada com filtro e desempate por id', async () => {
    const pagina = (await chamar('GET', '/api/v1/orders?page=2&pageSize=4', ids.cliente)).json();
    expect(pagina).toMatchObject({ page: 2, pageSize: 4, totalItems: 6, totalPages: 2 });
    expect(pagina.items.map((p: { id: string }) => p.id)).toEqual([pedido(6), pedido(5)]);

    const pendentes = (await chamar('GET', '/api/v1/orders?status=Pending', ids.cliente)).json();
    expect(pendentes.totalItems).toBe(3);
    expect(pendentes.items.every((p: { status: string }) => p.status === 'Pending')).toBe(true);

    const alem = (await chamar('GET', '/api/v1/orders?page=9', ids.cliente)).json();
    expect(alem).toMatchObject({ items: [], totalItems: 6, totalPages: 1 });
  });

  it('detalhe com escopo, fotos e propostas (escolhida primeiro, depois por valor)', async () => {
    const corpo = (await chamar('GET', `/api/v1/orders/${pedido(1)}`, ids.cliente)).json();
    expect(corpo).toMatchObject({
      title: 'Infiltração na laje',
      category: 'Impermeabilização',
      description: 'Umidade após chuva',
      location: 'Aldeota, Fortaleza',
      scope: { titulo: 'Infiltração na laje', extra: 1 }
    });
    expect(corpo.photos).toEqual([
      { id: '30000000-0000-4000-8000-000000000001', url: 'https://exemplo.com/a.jpg', description: 'Mancha' },
      { id: '30000000-0000-4000-8000-000000000002', url: 'pedidos/b.jpg' }
    ]);
    expect(corpo.proposals.map((p: { value: number }) => p.value)).toEqual([500.5, 900]);
    expect(corpo.proposals[0]).toMatchObject({ providerName: 'Paula Prestadora', status: 'Viewed', warranty: '90 dias' });

    const comEscolhida = (await chamar('GET', `/api/v1/orders/${pedido(2)}`, ids.cliente)).json();
    expect(comEscolhida.proposals.map((p: { status: string }) => p.status)).toEqual(['Chosen', 'Sent']);
    expect(comEscolhida.description).toBe('');

    const semEscopo = (await chamar('GET', `/api/v1/orders/${pedido(3)}`, ids.cliente)).json();
    expect(semEscopo).not.toHaveProperty('scope');
  });

  it('pedido de outro cliente responde 404', async () => {
    const resposta = await chamar('GET', `/api/v1/orders/${pedido(7)}`, ids.cliente);
    expect(resposta.statusCode).toBe(404);
  });

  it('finaliza cadastro de usuário sem perfil e recusa repetição', async () => {
    const novo = randomUUID();
    const payload = {
      name: 'Nova Cliente',
      cpf: '333.333.333-33',
      endereco: { logradouro: 'Rua A', numero: '10', bairro: 'Centro', cidade: 'Fortaleza', estado: 'ce', cep: '60000-000' },
      contato: { tipo: 'whatsapp', valor: '85999999999' }
    };

    const resposta = await chamar('POST', '/api/v1/users/me/complete-registration', novo, payload);
    expect(resposta.statusCode).toBe(200);
    expect(resposta.json()).toMatchObject({ id: novo, name: 'Nova Cliente', email: 'novo@teste.com', role: 'Cliente', cpf: '33333333333' });

    const [endereco] = await database.query<{ estado: string; cep: string; principal: boolean }>(
      'select estado, cep, principal from enderecos where id_usuario = $1',
      [novo]
    );
    expect(endereco).toEqual({ estado: 'CE', cep: '60000000', principal: true });

    const repetido = await chamar('POST', '/api/v1/users/me/complete-registration', novo, payload);
    expect(repetido.statusCode).toBe(409);
    expect(repetido.json().detail).toBe('Cadastro já finalizado.');

    const cpfDeOutro = await chamar('POST', '/api/v1/users/me/complete-registration', ids.outroCliente, { ...payload, cpf: '11111111111' });
    expect(cpfDeOutro.statusCode).toBe(409);
    expect(cpfDeOutro.json().detail).toBe("Já existe um usuário com o CPF '11111111111'.");
  });

  it('cria pedido com escopo e fotos e devolve 201 com o detalhe', async () => {
    const resposta = await chamar('POST', '/api/v1/orders', ids.cliente, {
      titulo: '  Troca de disjuntor ',
      categoria: 'Elétrica',
      descricao: 'Disjuntor desarma toda hora.',
      localizacao: 'Meireles, Fortaleza',
      urgencia: '',
      fotos: [{ url: 'https://exemplo.com/quadro.jpg', descricao: 'Quadro' }]
    });

    expect(resposta.statusCode).toBe(201);
    const corpo = resposta.json();
    expect(corpo).toMatchObject({ title: 'Troca de disjuntor', status: 'Pending', photos: [{ url: 'https://exemplo.com/quadro.jpg' }] });
    expect(resposta.headers.location).toMatch(new RegExp(`/api/v1/orders/${corpo.id}$`));
    expect(corpo.scope).toEqual({
      titulo: 'Troca de disjuntor',
      categoria: 'Elétrica',
      descricao: 'Disjuntor desarma toda hora.',
      localizacao: 'Meireles, Fortaleza'
    });

    const semCadastro = await chamar('POST', '/api/v1/orders', ids.outroCliente, {
      categoria: 'Elétrica',
      descricao: 'Disjuntor desarma toda hora.',
      localizacao: 'Meireles'
    });
    expect(semCadastro.statusCode).toBe(400);
    expect(semCadastro.json().detail).toBe('Finalize o cadastro antes de criar um pedido.');
  });

  it('admin desativa usuário e o token dele passa a ser recusado', async () => {
    const lista = await chamar('GET', '/api/v1/users', ids.admin);
    expect(lista.statusCode).toBe(200);

    const desativado = await chamar('PATCH', `/api/v1/users/${ids.outroCliente}/status`, ids.admin, { isActive: false });
    expect(desativado.statusCode).toBe(200);
    expect(desativado.json().isActive).toBe(false);

    expect((await chamar('GET', '/api/v1/users/me', ids.outroCliente)).statusCode).toBe(401);
  });

  it('cadastro público cria perfil Cliente; e-mail é case-insensitive (citext)', async () => {
    const resposta = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { name: 'Carla', email: 'Carla@Teste.com', password: 'SenhaForte123' }
    });
    expect(resposta.statusCode).toBe(201);
    expect(resposta.json()).toMatchObject({ email: 'carla@teste.com', role: 'Cliente' });

    const repetido = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { name: 'Carla', email: 'MARIA@teste.com', password: 'SenhaForte123' }
    });
    expect(repetido.statusCode).toBe(409);
  });

  describe('perfil (#61)', () => {
    const payload = {
      name: 'Perfil Cliente',
      cpf: '444.444.444-44',
      endereco: { logradouro: 'Rua B', numero: '20', bairro: 'Meireles', cidade: 'Fortaleza', estado: 'CE', cep: '60100-000' },
      contato: { tipo: 'telefone', valor: '85988887777' }
    };

    it('consulta e altera nome, endereço e contato sem mudar o CPF', async () => {
      const id = randomUUID();
      expect((await chamar('POST', '/api/v1/users/me/complete-registration', id, payload, 'perfil@teste.com')).statusCode).toBe(200);

      const emailDeOutro = await chamar('POST', '/api/v1/users/me/complete-registration', randomUUID(), payload, 'perfil@teste.com');
      expect(emailDeOutro.statusCode).toBe(409);

      const perfil = (await chamar('GET', '/api/v1/users/me/profile', id)).json();
      expect(perfil).toMatchObject({
        user: { id, name: 'Perfil Cliente', cpf: '44444444444' },
        endereco: { logradouro: 'Rua B', numero: '20', cep: '60100000', estado: 'CE' },
        contato: { tipo: 'telefone', valor: '85988887777' }
      });
      expect(perfil.endereco).not.toHaveProperty('complemento');

      const alterado = await chamar('PATCH', '/api/v1/users/me/profile', id, {
        name: '  Novo Nome ',
        endereco: { ...payload.endereco, logradouro: 'Av. C', complemento: 'Apto 1', cep: '60200000', estado: 'sp' },
        contato: { tipo: 'whatsapp', valor: '85911112222' }
      });
      expect(alterado.statusCode).toBe(200);
      expect(alterado.json()).toMatchObject({
        user: { name: 'Novo Nome', cpf: '44444444444' },
        endereco: { logradouro: 'Av. C', complemento: 'Apto 1', cep: '60200000', estado: 'SP' },
        contato: { tipo: 'whatsapp', valor: '85911112222' }
      });

      const [contagem] = await database.query<{ total: number }>(
        'select count(*) as "total" from enderecos where id_usuario = $1',
        [id]
      );
      expect(contagem?.total).toBe(1);
    });

    it('cria endereço e contato quando o usuário finalizado ainda não tem', async () => {
      const resposta = await chamar('PATCH', '/api/v1/users/me/profile', ids.cliente, {
        endereco: payload.endereco,
        contato: payload.contato
      });
      expect(resposta.statusCode).toBe(200);
      expect(resposta.json().endereco.logradouro).toBe('Rua B');
    });

    it('exige cadastro finalizado para endereço e contato e ao menos um campo', async () => {
      const semCpf = await chamar('PATCH', '/api/v1/users/me/profile', ids.admin, { contato: payload.contato });
      expect(semCpf.statusCode).toBe(400);
      expect(semCpf.json().detail).toBe('Finalize o cadastro antes de alterar endereço e contato.');

      const nomeSemCpf = await chamar('PATCH', '/api/v1/users/me/profile', ids.admin, { name: 'Ana A.' });
      expect(nomeSemCpf.statusCode).toBe(200);

      const vazio = await chamar('PATCH', '/api/v1/users/me/profile', ids.admin, {});
      expect(vazio.statusCode).toBe(400);
    });
  });

  describe('recuperação de senha (#70)', () => {
    const post = (url: string, payload: unknown, ip = '10.0.0.1') =>
      app.inject({ method: 'POST', url, payload: payload as object, remoteAddress: ip });

    it('solicita código sem revelar existência do e-mail', async () => {
      const existe = await post('/api/v1/auth/check-email', { email: 'MARIA@teste.com' });
      expect(existe.statusCode).toBe(200);

      const naoExiste = await post('/api/v1/auth/check-email', { email: 'ninguem@teste.com' });
      expect(naoExiste.statusCode).toBe(200);
      expect(naoExiste.json()).toEqual(existe.json());
      expect(supabase.recuperacoes).toContainEqual({ email: 'maria@teste.com', redirectTo: undefined });
    });

    it('troca a senha no Supabase Auth do usuário certo e exige 8 caracteres', async () => {
      const curta = await post('/api/v1/auth/reset-password', { email: 'maria@teste.com', newPassword: '123' }, '10.0.0.2');
      expect(curta.statusCode).toBe(400);

      const ausente = await post('/api/v1/auth/reset-password', { email: 'maria@teste.com', newPassword: 'NovaSenha123' }, '10.0.0.2');
      expect(ausente.statusCode).toBe(400);
      supabase.recoverySession = { accessToken: 'sessao-recuperacao', tokenType: 'bearer', refreshToken: null, expiresAtUtc: new Date(Date.now() + 60000), user: { id: ids.cliente, email: 'maria@teste.com' } };
      const resposta = await post('/api/v1/auth/reset-password', { email: 'maria@teste.com', token: '123456', newPassword: 'NovaSenha123' }, '10.0.0.2');
      expect(resposta.statusCode).toBe(200);
      expect(supabase.senhasAlteradas.at(-1)).toEqual({ userId: 'sessao-verificada', password: 'NovaSenha123' });
      expect((await post('/api/v1/auth/reset-password', { email: 'maria@teste.com', token: '123456', newPassword: 'OutraSenha123' }, '10.0.0.2')).statusCode).toBe(401);
    });

    it('limita tentativas por e-mail', async () => {
      const ultimas = [];
      for (let i = 0; i < 6; i++) {
        ultimas.push(await post('/api/v1/auth/reset-password', { email: 'pedro@teste.com', token: '000000', newPassword: 'SenhaNova123' }, `10.0.1.${i}`));
      }
      expect(ultimas.slice(0, 5).every(r => r.statusCode === 401)).toBe(true);
      expect(ultimas[5]!.statusCode).toBe(429);
    });
  });

  describe('fotos do pedido (#67)', () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

    const enviar = async (sub: string, conteudo: Buffer, tipo: string) => {
      const limite = '----resolvai';
      const corpo = Buffer.concat([
        Buffer.from(`--${limite}\r\nContent-Disposition: form-data; name="foto"; filename="foto"\r\nContent-Type: ${tipo}\r\n\r\n`),
        conteudo,
        Buffer.from(`\r\n--${limite}--\r\n`)
      ]);
      return app.inject({
        method: 'POST',
        url: '/api/v1/orders/photos',
        payload: corpo,
        headers: { authorization: `Bearer ${await token(sub)}`, 'content-type': `multipart/form-data; boundary=${limite}` }
      });
    };

    it('grava a foto na pasta do cliente e devolve a URL pública', async () => {
      const resposta = await enviar(ids.cliente, png, 'image/png');
      expect(resposta.statusCode).toBe(201);
      expect(resposta.json().url).toMatch(new RegExp(`/storage/v1/object/public/pedidos/${ids.cliente}/[0-9a-f-]+\\.png$`));
      expect(armazenamento.enviados.at(-1)).toMatchObject({ contentType: 'image/png', tamanho: png.length });
    });

    it('recusa arquivo que não é imagem, mesmo com Content-Type de imagem', async () => {
      const resposta = await enviar(ids.cliente, Buffer.from('<script>alert(1)</script>'), 'image/png');
      expect(resposta.statusCode).toBe(400);
      expect(resposta.json().detail).toBe('Envie uma foto JPG, PNG ou WEBP.');
    });

    it('recusa foto acima de 5 MB e cliente sem cadastro finalizado', async () => {
      const grande = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]);
      const resposta = await enviar(ids.cliente, grande, 'image/png');
      expect(resposta.statusCode).toBe(400);
      expect(resposta.json().detail).toBe('A foto deve ter no máximo 5 MB.');

      const semCadastro = await enviar(ids.admin, png, 'image/png');
      expect(semCadastro.statusCode).toBe(400);
      expect(semCadastro.json().detail).toBe('Finalize o cadastro antes de enviar fotos.');
    });

    it('recusa requisição que não é multipart', async () => {
      const resposta = await chamar('POST', '/api/v1/orders/photos', ids.cliente, { url: 'x' });
      expect(resposta.statusCode).toBe(400);
    });
  });

  describe('assistente de pedido (#69)', () => {
    it('repassa a conversa e devolve resposta e escopo', async () => {
      const resposta = await chamar('POST', '/api/v1/orders/assistant', ids.cliente, {
        messages: [{ role: 'user', content: 'A tomada da cozinha parou de funcionar.' }]
      });
      expect(resposta.statusCode).toBe(200);
      expect(resposta.json()).toEqual({
        reply: 'Em qual bairro e cidade fica o imóvel?',
        scope: { categoria: 'Elétrica', descricao: 'Tomada da cozinha sem energia.' },
        complete: false
      });
      expect(assistente.ultimaConversa).toHaveLength(1);
    });

    it('valida a conversa', async () => {
      const terminaComAssistente = await chamar('POST', '/api/v1/orders/assistant', ids.cliente, {
        messages: [
          { role: 'user', content: 'Oi' },
          { role: 'assistant', content: 'Olá' }
        ]
      });
      expect(terminaComAssistente.statusCode).toBe(400);
    });

    it('responde 503 quando o assistente está indisponível', async () => {
      assistente.erro = new ServicoIndisponivelException('O assistente de pedidos não está configurado neste servidor.');
      const resposta = await chamar('POST', '/api/v1/orders/assistant', ids.cliente, {
        messages: [{ role: 'user', content: 'Preciso pintar a sala.' }]
      });
      assistente.erro = undefined;
      expect(resposta.statusCode).toBe(503);
      expect(resposta.json().detail).toBe('O assistente de pedidos não está configurado neste servidor.');
    });
  });

  describe('propostas do pedido (#83)', () => {
    const p = {
      cliente: '60000000-0000-4000-8000-000000000001',
      outro: '60000000-0000-4000-8000-000000000002',
      ana: '60000000-0000-4000-8000-0000000000a1',
      bruno: '60000000-0000-4000-8000-0000000000b2',
      carla: '60000000-0000-4000-8000-0000000000c3'
    };
    const pedidoA = '61000000-0000-4000-8000-000000000001';
    const pedidoVazio = '61000000-0000-4000-8000-000000000002';
    const proposta = { ana: '62000000-0000-4000-8000-0000000000a1', bruno: '62000000-0000-4000-8000-0000000000b2', carla: '62000000-0000-4000-8000-0000000000c3' };
    const url = (sufixo = '') => `/api/v1/orders/${pedidoA}/proposals${sufixo}`;
    const nomes = (corpo: { providerName: string }[]) => corpo.map(item => item.providerName);

    beforeAll(async () => {
      await pglite.exec(`
        insert into users (id, name, email, role, cpf, created_at) values
          ('${p.cliente}', 'Cliente Propostas', 'cp@teste.com', 'Cliente', '70000000011', now()),
          ('${p.outro}', 'Outro Cliente', 'oc@teste.com', 'Cliente', '70000000022', now()),
          ('${p.ana}', 'Ana Eletricista', 'ana.e@teste.com', 'Prestador', null, '2026-01-10T12:00:00Z'),
          ('${p.bruno}', 'Bruno Pedreiro', 'bruno.p@teste.com', 'Prestador', null, '2026-02-01T12:00:00Z'),
          ('${p.carla}', 'Carla Pintora', 'carla.p@teste.com', 'Prestador', null, '2026-03-01T12:00:00Z');

        insert into pedidos (id, id_cliente, escopo, status) values
          ('${pedidoA}', '${p.cliente}', '{"titulo":"Reforma"}', 'aberto'),
          ('${pedidoVazio}', '${p.cliente}', '{"titulo":"Sem propostas"}', 'aberto'),
          -- serviços já concluídos pelo prestador escolhido: Ana 2 (notas 5 e 4), Bruno 1 (nota 3)
          ('61000000-0000-4000-8000-0000000000a1', '${p.outro}', '{"titulo":"c1"}', 'concluido'),
          ('61000000-0000-4000-8000-0000000000a2', '${p.outro}', '{"titulo":"c2"}', 'concluido'),
          ('61000000-0000-4000-8000-0000000000b1', '${p.outro}', '{"titulo":"c3"}', 'concluido');

        insert into propostas (id, id_pedido, id_prestador, status, valor, prazo, prazo_dias, descricao, garantia, data_criacao) values
          ('${proposta.ana}', '${pedidoA}', '${p.ana}', 'enviada', 900.00, '10 dias', 10, 'Completa', '1 ano', '2026-10-01T10:00:00Z'),
          ('${proposta.bruno}', '${pedidoA}', '${p.bruno}', 'enviada', 500.50, 'três dias', 3, null, null, '2026-10-02T10:00:00Z'),
          ('${proposta.carla}', '${pedidoA}', '${p.carla}', 'enviada', 700.00, 'a combinar', null, null, '90 dias', '2026-10-03T10:00:00Z'),
          ('62000000-0000-4000-8000-0000000001a1', '61000000-0000-4000-8000-0000000000a1', '${p.ana}', 'escolhida', 100, null, null, null, null, now()),
          ('62000000-0000-4000-8000-0000000001a2', '61000000-0000-4000-8000-0000000000a2', '${p.ana}', 'escolhida', 100, null, null, null, null, now()),
          ('62000000-0000-4000-8000-0000000001b1', '61000000-0000-4000-8000-0000000000b1', '${p.bruno}', 'escolhida', 100, null, null, null, null, now());

        insert into avaliacoes (id_pedido, id_cliente, id_prestador, nota) values
          ('61000000-0000-4000-8000-0000000000a1', '${p.outro}', '${p.ana}', 5),
          ('61000000-0000-4000-8000-0000000000a2', '${p.outro}', '${p.ana}', 4),
          ('61000000-0000-4000-8000-0000000000b1', '${p.outro}', '${p.bruno}', 3);
      `);
    });

    it('lista por preço crescente (padrão) com data de envio, prazo e avaliação do prestador', async () => {
      const resposta = await chamar('GET', url(), p.cliente);
      expect(resposta.statusCode).toBe(200);
      const corpo = resposta.json();
      expect(nomes(corpo)).toEqual(['Bruno Pedreiro', 'Carla Pintora', 'Ana Eletricista']);
      expect(corpo[2]).toEqual({
        id: proposta.ana,
        providerId: p.ana,
        providerName: 'Ana Eletricista',
        status: 'Sent',
        value: 900,
        deadline: '10 dias',
        deadlineDays: 10,
        description: 'Completa',
        warranty: '1 ano',
        createdAt: '2026-10-01T10:00:00.000Z',
        providerRating: { average: 4.5, count: 2 }
      });
      // Sem avaliação: média nula e contagem zero; campos opcionais ausentes são omitidos.
      expect(corpo[1].providerRating).toEqual({ average: null, count: 0 });
      expect(corpo[1]).not.toHaveProperty('deadlineDays');
      expect(corpo[0].providerRating).toEqual({ average: 3, count: 1 });
    });

    it('ordena por preço, prazo e avaliação nas duas direções, deixando os sem dado por último', async () => {
      const ordem = async (query: string) => nomes((await chamar('GET', url(query), p.cliente)).json());
      expect(await ordem('?sort=price&direction=desc')).toEqual(['Ana Eletricista', 'Carla Pintora', 'Bruno Pedreiro']);
      expect(await ordem('?sort=deadline')).toEqual(['Bruno Pedreiro', 'Ana Eletricista', 'Carla Pintora']);
      expect(await ordem('?sort=deadline&direction=desc')).toEqual(['Ana Eletricista', 'Bruno Pedreiro', 'Carla Pintora']);
      expect(await ordem('?sort=rating')).toEqual(['Ana Eletricista', 'Bruno Pedreiro', 'Carla Pintora']);
      expect(await ordem('?sort=rating&direction=asc')).toEqual(['Bruno Pedreiro', 'Ana Eletricista', 'Carla Pintora']);
      expect(await ordem('?sort=RATING&direction=DESC')).toEqual(['Ana Eletricista', 'Bruno Pedreiro', 'Carla Pintora']);
    });

    it('ordenação inválida responde 400; pedido sem propostas responde lista vazia', async () => {
      expect((await chamar('GET', url('?sort=nome'), p.cliente)).statusCode).toBe(400);
      expect((await chamar('GET', url('?direction=cima'), p.cliente)).statusCode).toBe(400);
      const vazio = await chamar('GET', `/api/v1/orders/${pedidoVazio}/proposals`, p.cliente);
      expect(vazio.statusCode).toBe(200);
      expect(vazio.json()).toEqual([]);
    });

    it('só o dono vê: outro cliente e pedido inexistente respondem 404', async () => {
      expect((await chamar('GET', url(), p.outro)).statusCode).toBe(404);
      expect((await chamar('GET', url(`/${proposta.ana}`), p.outro)).statusCode).toBe(404);
      expect((await chamar('GET', `/api/v1/orders/${randomUUID()}/proposals`, p.cliente)).statusCode).toBe(404);
    });

    it('a listagem e o detalhe do pedido não marcam nada como visualizada', async () => {
      await chamar('GET', url(), p.cliente);
      await chamar('GET', `/api/v1/orders/${pedidoA}`, p.cliente);
      const status = (await pglite.query<{ status: string }>(`select status from propostas where id_pedido = '${pedidoA}'`)).rows.map(r => r.status);
      expect(status).toEqual(['enviada', 'enviada', 'enviada']);
    });

    it('detalhe traz o resumo do prestador e marca como visualizada, alimentando a Home', async () => {
      const antes = (await chamar('GET', '/api/v1/home/summary', p.cliente)).json().proposals;
      expect(antes).toEqual({ total: 3, awaitingDecision: 3, unviewed: 3 });

      const resposta = await chamar('GET', url(`/${proposta.ana}`), p.cliente);
      expect(resposta.statusCode).toBe(200);
      expect(resposta.json()).toMatchObject({
        id: proposta.ana,
        status: 'Viewed',
        providerRating: { average: 4.5, count: 2 },
        providerProfile: { memberSince: '2026-01-10T12:00:00.000Z', completedServices: 2 }
      });
      expect((await pglite.query<{ status: string }>(`select status from propostas where id = '${proposta.ana}'`)).rows[0]!.status).toBe('visualizada');

      // Abrir de novo não muda nada, e a Home passa a mostrar uma proposta a menos para conferir.
      expect((await chamar('GET', url(`/${proposta.ana}`), p.cliente)).json().status).toBe('Viewed');
      const depois = (await chamar('GET', '/api/v1/home/summary', p.cliente)).json().proposals;
      expect(depois).toEqual({ total: 3, awaitingDecision: 3, unviewed: 2 });
    });

    it('proposta de outro pedido ou inexistente responde 404 e o resumo conta só serviços concluídos', async () => {
      expect((await chamar('GET', `/api/v1/orders/${pedidoVazio}/proposals/${proposta.bruno}`, p.cliente)).statusCode).toBe(404);
      expect((await chamar('GET', url(`/${randomUUID()}`), p.cliente)).statusCode).toBe(404);
      const bruno = (await chamar('GET', url(`/${proposta.bruno}`), p.cliente)).json();
      expect(bruno.providerProfile.completedServices).toBe(1);
      const carla = (await chamar('GET', url(`/${proposta.carla}`), p.cliente)).json();
      expect(carla.providerProfile.completedServices).toBe(0);
    });

    it('o detalhe do pedido passa a incluir data de envio, prazo numérico e avaliação nas propostas', async () => {
      const corpo = (await chamar('GET', `/api/v1/orders/${pedidoA}`, p.cliente)).json();
      expect(corpo.proposals[0]).toMatchObject({ providerName: 'Bruno Pedreiro', createdAt: '2026-10-02T10:00:00.000Z', deadlineDays: 3, providerRating: { average: 3, count: 1 } });
    });

    it('a migração 014 pode ser reaplicada sem erro e sem perder dados', async () => {
      const script = readFileSync(join(import.meta.dirname, '..', 'db', 'scripts', '014_alter_propostas_data_e_prazo.sql'), 'utf8');
      await pglite.exec(script);
      const [linha] = (await pglite.query<{ prazo_dias: number }>(`select prazo_dias from propostas where id = '${proposta.ana}'`)).rows;
      expect(linha!.prazo_dias).toBe(10);
    });

    it('a migração 014 rejeita prazo numérico que não seja positivo', async () => {
      await expect(pglite.exec(`update propostas set prazo_dias = 0 where id = '${proposta.ana}'`)).rejects.toThrow(/ck_propostas_prazo_dias/);
    });
  });

  describe('app do prestador', () => {
    const u = {
      maria: '71000000-0000-4000-8000-000000000001',
      joao: '71000000-0000-4000-8000-000000000002',
      paulo: '71000000-0000-4000-8000-0000000000a1',
      pietra: '71000000-0000-4000-8000-0000000000a2',
      pedro: '71000000-0000-4000-8000-0000000000a3'
    };
    const o = (n: number) => `72000000-0000-4000-8000-00000000000${n}`;
    const escopo = (titulo: string, categoria: string, localizacao: string, extra = '') =>
      `'{"titulo":"${titulo}","categoria":"${categoria}","descricao":"Descrição do pedido ${titulo} [zzp]","localizacao":"${localizacao}"${extra}}'`;
    const proposta = { value: 450.5, deadlineDays: 10, description: 'Troco a tomada e testo o circuito', warranty: '90 dias de garantia' };
    const corpoDe = async (resposta: Promise<{ json: () => unknown }>) => (await resposta).json() as any;
    let eletrica = '';
    let pintura = '';
    let propostaPaulo = '';
    let propostaPedro = '';

    beforeAll(async () => {
      await pglite.exec(`
        insert into users (id, name, email, role, cpf) values
          ('${u.maria}', 'Maria Silva Souza', 'maria.souza@exemplo.com', 'Cliente', '81000000001'),
          ('${u.joao}', 'João Pereira', 'joao.p@exemplo.com', 'Cliente', '81000000002'),
          ('${u.paulo}', 'Paulo Eletricista', 'paulo@exemplo.com', 'Prestador', '81000000011'),
          ('${u.pietra}', 'Pietra Sem Cadastro', 'pietra@exemplo.com', 'Prestador', null),
          ('${u.pedro}', 'Pedro Pintor', 'pedro.pintor@exemplo.com', 'Prestador', '81000000013');

        insert into fornecedores(id_usuario,tipo_pessoa,nome_exibicao,cidade_atuacao,uf_atuacao) values
          ('${u.paulo}','PF','Paulo Eletricista','Quixadá','CE'),
          ('${u.pedro}','PF','Pedro Pintor','Quixadá','CE');

        insert into pedidos (id, id_cliente, escopo, status, data_criacao) values
          ('${o(1)}', '${u.maria}', ${escopo('Tomada sem energia', 'Elétrica', 'Centro, Quixadá', ',"urgencia":"Urgente","detalhes":"Apartamento no 2º andar","especificacoes":"Trocar a tomada"')}, 'aberto', now() - interval '1 hour'),
          ('${o(2)}', '${u.maria}', ${escopo('Pintar a sala', 'Pintura', 'Planalto, Quixadá')}, 'aberto', now() - interval '2 hours'),
          ('${o(3)}', '${u.maria}', ${escopo('Vazamento na pia', 'Hidráulica', 'Centro, Sobral')}, 'aberto', now() - interval '3 hours'),
          ('${o(4)}', '${u.maria}', ${escopo('Pedido cancelado', 'Elétrica', 'Centro, Quixadá')}, 'cancelado', now() - interval '5 hours'),
          ('${o(5)}', '${u.maria}', ${escopo('Já contratado', 'Elétrica', 'Centro, Quixadá')}, 'aberto', now() - interval '6 hours'),
          ('${o(6)}', '${u.joao}', ${escopo('Chuveiro queimado', 'Elétrica', 'Centro, Quixadá')}, 'aberto', now() - interval '4 hours');

        insert into fotos_pedido (id, id_pedido, foto, descricao) values
          ('73000000-0000-4000-8000-000000000001', '${o(1)}', 'https://exemplo.com/tomada.jpg', 'A tomada');

        insert into propostas (id, id_pedido, id_prestador, status, valor) values
          ('74000000-0000-4000-8000-000000000001', '${o(5)}', '${u.pedro}', 'escolhida', 300);
      `);
    });

    const login = (sub: string) => sub;

    it('o catálogo usa as especialidades existentes e seus códigos, para qualquer usuário autenticado', async () => {
      const resposta = await chamar('GET', '/api/v1/catalog/categories', u.maria);
      expect(resposta.statusCode).toBe(200);
      const categorias = resposta.json() as { id: string; slug: string; name: string }[];
      expect(categorias.length).toBeGreaterThanOrEqual(6);
      expect(categorias.map(c => c.name)).toEqual(expect.arrayContaining(['Elétrica', 'Hidráulica', 'Pintura', 'Impermeabilização']));
      eletrica = categorias.find(c => c.slug === 'eletrica')!.id;
      pintura = categorias.find(c => c.slug === 'pintura')!.id;
      expect(eletrica).toBe('eletrica');
      expect(pintura).toBe('pintura');
      expect((await app.inject({ method: 'GET', url: '/api/v1/catalog/categories' })).statusCode).toBe(401);
    });

    it('rotas do prestador respondem 403 para quem não é Prestador e 401 sem token', async () => {
      for (const url of ['/api/v1/provider/profile', '/api/v1/provider/summary', '/api/v1/provider/orders', '/api/v1/provider/proposals']) {
        expect((await chamar('GET', url, u.maria)).statusCode).toBe(403);
        expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
      }
    });

    it('cadastro do fornecedor exige PF/PJ e grava perfil profissional completo', async () => {
      supabase.novoUsuario = undefined;
      supabase.session = undefined;
      const resposta = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register-provider',
        payload: { name: 'Rita Reformas', email: 'Rita@Exemplo.com', password: 'SenhaForte123', tipoPessoa: 'PF', cpf: '11144477735', nomeExibicao: 'Rita Reformas', telefone: '85999999999', cidadeAtuacao: 'Fortaleza', ufAtuacao: 'CE', especialidades: ['eletrica'] }
      });
      expect(resposta.statusCode).toBe(201);
      expect(resposta.json()).toMatchObject({ email: 'rita@exemplo.com', tipoPessoa: 'PF', especialidades: ['eletrica'] });
      expect((await app.inject({ method: 'POST', url: '/api/v1/auth/register-provider', payload: { name: 'Rita', email: 'RITA@exemplo.com', password: 'SenhaForte123' } })).statusCode).toBe(400);
    });

    it('perfil começa vazio e só fica completo com cadastro finalizado, categoria e cidade', async () => {
      expect((await corpoDe(chamar('GET', '/api/v1/provider/profile', login(u.paulo))))).toEqual({
        categories: [], cities: ['Quixadá'], registrationComplete: true, onboardingComplete: false
      });
      expect((await corpoDe(chamar('GET', '/api/v1/provider/profile', u.pietra)))).toMatchObject({ registrationComplete: false, onboardingComplete: false });
    });

    it('PUT substitui especialidades e a cidade principal, recusa múltiplas cidades e valida entradas', async () => {
      const resposta = await chamar('PUT', '/api/v1/provider/profile', u.paulo, { categoryIds: [eletrica, pintura, eletrica], cities: ['Quixadá'] });
      expect(resposta.statusCode).toBe(200);
      expect(resposta.json()).toMatchObject({ cities: ['Quixadá'], registrationComplete: true, onboardingComplete: true });
      expect(resposta.json().categories.map((c: { slug: string }) => c.slug)).toEqual(['eletrica', 'pintura']);

      expect((await chamar('PUT', '/api/v1/provider/profile', u.paulo, { categoryIds: [randomUUID()], cities: ['Fortaleza'] })).statusCode).toBe(400);
      expect((await chamar('PUT', '/api/v1/provider/profile', u.paulo, { categoryIds: [], cities: [] })).statusCode).toBe(400);
      expect((await chamar('PUT', '/api/v1/provider/profile', u.paulo, { categoryIds: [eletrica], cities: ['x'] })).statusCode).toBe(400);
      expect((await chamar('PUT', '/api/v1/provider/profile', u.paulo, { categoryIds: [eletrica], cities: ['Quixadá', 'Fortaleza'] })).statusCode).toBe(400);
      // A conta sem perfil precisa concluir o cadastro profissional antes de escolher áreas.
      const pietra = await chamar('PUT', '/api/v1/provider/profile', u.pietra, { categoryIds: [eletrica], cities: ['Quixadá'] });
      expect(pietra.statusCode).toBe(400);
      expect(pietra.json().detail).toContain('Finalize o cadastro profissional');
      // Pedro, na pintura de Quixadá, fica fora dos pedidos de elétrica.
      await chamar('PUT', '/api/v1/provider/profile', u.pedro, { categoryIds: [pintura], cities: ['Quixadá'] });
    });

    it('resumo conta pedidos novos e compatíveis só entre os abertos sem proposta escolhida', async () => {
      const corpo = await corpoDe(chamar('GET', '/api/v1/provider/summary', u.paulo));
      // Há pedidos de outros testes no mesmo banco: os novos são ao menos os 4 deste bloco; os compatíveis (Quixadá) são só os daqui.
      expect(corpo.newOrdersLast24h).toBeGreaterThanOrEqual(4);
      expect(corpo.compatibleOpenOrders).toBe(3);
      expect(corpo.proposals).toEqual({ total: 0, sent: 0, viewed: 0, chosen: 0, notChosen: 0 });
    });

    it('feed: compatíveis primeiro, sem pedidos encerrados ou já contratados, e sem dados pessoais do contratante', async () => {
      const resposta = await chamar('GET', '/api/v1/provider/orders?q=zzp', u.paulo);
      expect(resposta.statusCode).toBe(200);
      const corpo = resposta.json();
      expect(corpo.items.map((i: { id: string }) => i.id)).toEqual([o(1), o(2), o(6), o(3)]);
      expect(corpo.items.map((i: { compatible: boolean }) => i.compatible)).toEqual([true, true, true, false]);
      expect(corpo).toMatchObject({ page: 1, pageSize: 10, totalItems: 4, totalPages: 1 });
      expect(corpo.items[0]).toEqual({
        id: o(1), title: 'Tomada sem energia', category: 'Elétrica', location: 'Centro, Quixadá', urgency: 'Urgente',
        createdAt: expect.any(String), proposalsCount: 0, coverPhotoUrl: 'https://exemplo.com/tomada.jpg',
        customerFirstName: 'Maria', compatible: true
      });
      const texto = JSON.stringify(corpo);
      for (const proibido of ['Souza', 'maria.souza', '81000000001', 'João Pereira', 'joao.p@']) expect(texto).not.toContain(proibido);
    });

    it('feed: filtros por categoria, cidade, urgência, texto e compatibilidade, e paginação', async () => {
      // [zzp] marca os pedidos deste bloco no texto; cidade e categoria usam os próprios filtros.
      const ids = async (query: string) => (await corpoDe(chamar('GET', `/api/v1/provider/orders${query}`, u.paulo))).items.map((i: { id: string }) => i.id);
      expect(await ids('?q=zzp&category=eletrica')).toEqual([o(1), o(6)]);
      expect(await ids('?q=zzp&category=ELETRICA')).toEqual([o(1), o(6)]);
      expect(await ids('?q=zzp&city=SOBRAL')).toEqual([o(3)]);
      expect(await ids('?q=zzp&city=quixada&compatible=true')).toEqual([o(1), o(2), o(6)]);
      expect(await ids('?compatible=true')).toEqual([o(1), o(2), o(6)]);
      expect(await ids('?q=zzp&urgency=Urgente')).toEqual([o(1)]);
      expect(await ids('?q=TOMADA')).toEqual([o(1)]);
      expect(await ids('?q=pintar+a+sala')).toEqual([o(2)]);
      expect(await ids('?q=nada-disso')).toEqual([]);
      expect(await ids('?q=zzp&category=inexistente')).toEqual([]);
      const pagina2 = await corpoDe(chamar('GET', '/api/v1/provider/orders?q=zzp&pageSize=3&page=2', u.paulo));
      expect(pagina2).toMatchObject({ page: 2, pageSize: 3, totalItems: 4, totalPages: 2 });
      expect(pagina2.items.map((i: { id: string }) => i.id)).toEqual([o(3)]);
      expect((await chamar('GET', '/api/v1/provider/orders?pageSize=0', u.paulo)).statusCode).toBe(400);
      expect((await chamar('GET', '/api/v1/provider/orders?compatible=talvez', u.paulo)).statusCode).toBe(400);
      // Para o Pedro (pintura em Fortaleza) só o pedido de pintura é compatível.
      expect((await corpoDe(chamar('GET', '/api/v1/provider/orders?compatible=true', u.pedro))).items.map((i: { id: string }) => i.id)).toEqual([o(2)]);
    });

    it('detalhe: escopo completo e fotos para pedido aberto; 404 para encerrado ou inexistente', async () => {
      const corpo = await corpoDe(chamar('GET', `/api/v1/provider/orders/${o(1)}`, u.paulo));
      expect(corpo).toMatchObject({
        id: o(1), title: 'Tomada sem energia', description: 'Descrição do pedido Tomada sem energia [zzp]', details: 'Apartamento no 2º andar',
        specifications: 'Trocar a tomada', urgency: 'Urgente', status: 'Pending', open: true, compatible: true, customerFirstName: 'Maria'
      });
      expect(corpo.photos).toEqual([{ id: '73000000-0000-4000-8000-000000000001', url: 'https://exemplo.com/tomada.jpg', description: 'A tomada' }]);
      expect(corpo).not.toHaveProperty('myProposal');
      expect(JSON.stringify(corpo)).not.toContain('Souza');

      expect((await chamar('GET', `/api/v1/provider/orders/${o(4)}`, u.paulo)).statusCode).toBe(404);
      expect((await chamar('GET', `/api/v1/provider/orders/${randomUUID()}`, u.paulo)).statusCode).toBe(404);
      expect((await chamar('GET', '/api/v1/provider/orders/abc', u.paulo)).statusCode).toBe(404);
      // Pedido já contratado continua visível, mas deixa claro que não recebe mais propostas.
      expect((await corpoDe(chamar('GET', `/api/v1/provider/orders/${o(5)}`, u.paulo))).open).toBe(false);
    });

    it('enviar proposta: 201 com prazo em texto, e recusa duplicada, pedido fechado e dados inválidos', async () => {
      const resposta = await chamar('POST', `/api/v1/provider/orders/${o(1)}/proposals`, u.paulo, proposta);
      expect(resposta.statusCode).toBe(201);
      const corpo = resposta.json();
      propostaPaulo = corpo.id;
      expect(corpo).toMatchObject({
        orderId: o(1), orderTitle: 'Tomada sem energia', orderStatus: 'Pending', status: 'Sent', value: 450.5,
        deadline: '10 dias', deadlineDays: 10, description: proposta.description, warranty: proposta.warranty
      });
      expect(resposta.headers.location).toContain(`/api/v1/provider/proposals/${corpo.id}`);

      const duplicada = await chamar('POST', `/api/v1/provider/orders/${o(1)}/proposals`, u.paulo, proposta);
      expect(duplicada.statusCode).toBe(409);
      expect(duplicada.json().detail).toContain('já enviou uma proposta');
      expect((await chamar('POST', `/api/v1/provider/orders/${o(4)}/proposals`, u.paulo, proposta)).json().detail).toBe('Este pedido não recebe mais propostas.');
      expect((await chamar('POST', `/api/v1/provider/orders/${o(5)}/proposals`, u.paulo, proposta)).statusCode).toBe(409);
      expect((await chamar('POST', `/api/v1/provider/orders/${randomUUID()}/proposals`, u.paulo, proposta)).statusCode).toBe(404);

      const semCadastro = await chamar('POST', `/api/v1/provider/orders/${o(2)}/proposals`, u.pietra, proposta);
      expect(semCadastro.statusCode).toBe(400);
      expect(semCadastro.json().detail).toBe('Finalize o cadastro antes de enviar uma proposta.');

      for (const invalido of [
        { ...proposta, value: 0 }, { ...proposta, value: 10.123 }, { ...proposta, value: -5 },
        { ...proposta, deadlineDays: 0 }, { ...proposta, deadlineDays: 366 }, { ...proposta, deadlineDays: 2.5 },
        { ...proposta, description: 'curta' }, { ...proposta, warranty: 'ab' }, { ...proposta, warranty: '   ' },
        { ...proposta, extra: 1 }, { value: 100 }
      ]) {
        expect((await chamar('POST', `/api/v1/provider/orders/${o(2)}/proposals`, u.paulo, invalido)).statusCode, JSON.stringify(invalido)).toBe(400);
      }

      // A nova regra impede propor fora das especialidades; após atualizar o perfil, permite.
      expect((await chamar('POST', `/api/v1/provider/orders/${o(1)}/proposals`, u.pedro, proposta)).statusCode).toBe(404);
      expect((await chamar('PUT', '/api/v1/provider/profile', u.pedro, { categoryIds: [pintura, eletrica], cities: ['Quixadá'] })).statusCode).toBe(200);
      const outra = await chamar('POST', `/api/v1/provider/orders/${o(1)}/proposals`, u.pedro, { ...proposta, value: 520, deadlineDays: 1 });
      expect(outra.statusCode).toBe(201);
      expect(outra.json().deadline).toBe('1 dia');
      propostaPedro = outra.json().id;
    });

    it('feed e detalhe passam a mostrar a proposta enviada e a contagem do pedido', async () => {
      const item = (await corpoDe(chamar('GET', '/api/v1/provider/orders?q=zzp', u.paulo))).items.find((i: { id: string }) => i.id === o(1));
      expect(item).toMatchObject({ myProposalId: propostaPaulo, proposalsCount: 2 });
      const detalhe = await corpoDe(chamar('GET', `/api/v1/provider/orders/${o(1)}`, u.paulo));
      expect(detalhe.myProposal).toMatchObject({ id: propostaPaulo, status: 'Sent', value: 450.5 });
    });

    it('minhas propostas: filtro por status, busca, totais e isolamento entre prestadores', async () => {
      const lista = await corpoDe(chamar('GET', '/api/v1/provider/proposals', u.paulo));
      expect(lista.items.map((i: { id: string }) => i.id)).toEqual([propostaPaulo]);
      expect(lista).toMatchObject({ totalItems: 1, counts: { total: 1, sent: 1, viewed: 0, chosen: 0, notChosen: 0 } });
      expect((await corpoDe(chamar('GET', '/api/v1/provider/proposals?status=sent', u.paulo))).totalItems).toBe(1);
      expect((await corpoDe(chamar('GET', '/api/v1/provider/proposals?status=Chosen', u.paulo))).totalItems).toBe(0);
      expect((await corpoDe(chamar('GET', '/api/v1/provider/proposals?q=TOMADA', u.paulo))).totalItems).toBe(1);
      expect((await corpoDe(chamar('GET', '/api/v1/provider/proposals?q=pintar', u.paulo))).totalItems).toBe(0);
      expect((await chamar('GET', '/api/v1/provider/proposals?status=outra', u.paulo)).statusCode).toBe(400);

      expect((await chamar('GET', `/api/v1/provider/proposals/${propostaPaulo}`, u.paulo)).statusCode).toBe(200);
      expect((await chamar('GET', `/api/v1/provider/proposals/${propostaPaulo}`, u.pedro)).statusCode).toBe(404);
      const doPedro = await corpoDe(chamar('GET', '/api/v1/provider/proposals', u.pedro));
      expect(doPedro.items.map((i: { id: string }) => i.id)).toEqual([propostaPedro, '74000000-0000-4000-8000-000000000001']);
      expect(doPedro.counts).toEqual({ total: 2, sent: 1, viewed: 0, chosen: 1, notChosen: 0 });
    });

    it('editar proposta: altera campos, reescreve o prazo em texto e recusa vazio ou de outro prestador', async () => {
      const resposta = await chamar('PATCH', `/api/v1/provider/proposals/${propostaPaulo}`, u.paulo, { value: 400, deadlineDays: 5 });
      expect(resposta.statusCode).toBe(200);
      expect(resposta.json()).toMatchObject({ value: 400, deadlineDays: 5, deadline: '5 dias', description: proposta.description });
      expect((await chamar('PATCH', `/api/v1/provider/proposals/${propostaPaulo}`, u.paulo, {})).statusCode).toBe(400);
      expect((await chamar('PATCH', `/api/v1/provider/proposals/${propostaPaulo}`, u.paulo, { value: 0 })).statusCode).toBe(400);
      expect((await chamar('PATCH', `/api/v1/provider/proposals/${propostaPaulo}`, u.pedro, { value: 100 })).statusCode).toBe(404);
    });

    it('o contratante abrir o detalhe marca a proposta como visualizada para o prestador', async () => {
      const detalhe = await corpoDe(chamar('GET', `/api/v1/orders/${o(1)}/proposals/${propostaPaulo}`, u.maria));
      expect(detalhe.status).toBe('Viewed');
      expect((await corpoDe(chamar('GET', '/api/v1/provider/proposals', u.paulo))).counts).toMatchObject({ sent: 0, viewed: 1 });
      // Visualizada ainda pode ser editada.
      expect((await chamar('PATCH', `/api/v1/provider/proposals/${propostaPaulo}`, u.paulo, { warranty: '120 dias de garantia' })).statusCode).toBe(200);
    });

    it('aceite (#84): escolhe a proposta, marca as outras como NotChosen e mantém o pedido aberto', async () => {
      const antes = (await corpoDe(chamar('GET', '/api/v1/home/summary', u.maria))).proposals;

      expect((await chamar('POST', `/api/v1/orders/${o(1)}/proposals/${propostaPaulo}/accept`, u.joao)).statusCode).toBe(404);
      expect((await chamar('POST', `/api/v1/orders/${o(2)}/proposals/${propostaPaulo}/accept`, u.maria)).statusCode).toBe(404);
      expect((await chamar('POST', `/api/v1/orders/${o(1)}/proposals/abc/accept`, u.maria)).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/v1/orders/${o(1)}/proposals/${propostaPaulo}/accept` })).statusCode).toBe(401);

      const resposta = await chamar('POST', `/api/v1/orders/${o(1)}/proposals/${propostaPaulo}/accept`, u.maria);
      expect(resposta.statusCode).toBe(200);
      const pedido = resposta.json();
      expect(pedido.status).toBe('Pending');
      expect(Object.fromEntries(pedido.proposals.map((p: { id: string; status: string }) => [p.id, p.status]))).toEqual({
        [propostaPaulo]: 'Chosen', [propostaPedro]: 'NotChosen'
      });
      expect(pedido.updatedAt).toEqual(expect.any(String));

      const repetido = await chamar('POST', `/api/v1/orders/${o(1)}/proposals/${propostaPaulo}/accept`, u.maria);
      expect(repetido.statusCode).toBe(409);
      expect(repetido.json().detail).toBe('Este pedido já tem uma proposta aceita.');
      expect((await chamar('POST', `/api/v1/orders/${o(1)}/proposals/${propostaPedro}/accept`, u.maria)).statusCode).toBe(409);
      // Pedido encerrado não aceita.
      await pglite.exec(`insert into propostas (id_pedido, id_prestador, status, valor) values ('${o(4)}', '${u.paulo}', 'enviada', 10)`);
      const propostaNoCancelado = (await pglite.query<{ id: string }>(`select id from propostas where id_pedido = '${o(4)}'`)).rows[0]!.id;
      expect((await chamar('POST', `/api/v1/orders/${o(4)}/proposals/${propostaNoCancelado}/accept`, u.maria)).json().detail).toContain('não aceita mais');
      await pglite.exec(`delete from propostas where id_pedido = '${o(4)}'`);

      // As duas propostas do pedido deixaram de aguardar decisão na Home do contratante.
      const depois = (await corpoDe(chamar('GET', '/api/v1/home/summary', u.maria))).proposals;
      expect(depois.awaitingDecision).toBe(antes.awaitingDecision - 2);
    });

    it('depois do aceite: prestador vê Chosen e NotChosen, não edita nem retira, e o pedido sai do feed', async () => {
      const paulo = await corpoDe(chamar('GET', '/api/v1/provider/proposals', u.paulo));
      expect(paulo.items[0]).toMatchObject({ id: propostaPaulo, status: 'Chosen', orderStatus: 'Pending' });
      expect(paulo.counts).toMatchObject({ chosen: 1, notChosen: 0 });
      expect((await corpoDe(chamar('GET', '/api/v1/provider/proposals', u.pedro))).counts).toMatchObject({ notChosen: 1 });

      for (const [sub, id] of [[u.paulo, propostaPaulo], [u.pedro, propostaPedro]] as const) {
        expect((await chamar('PATCH', `/api/v1/provider/proposals/${id}`, sub, { value: 1 })).statusCode).toBe(409);
        expect((await chamar('DELETE', `/api/v1/provider/proposals/${id}`, sub)).statusCode).toBe(409);
      }
      expect((await corpoDe(chamar('GET', '/api/v1/provider/orders?q=zzp', u.paulo))).items.map((i: { id: string }) => i.id)).not.toContain(o(1));
      expect((await corpoDe(chamar('GET', `/api/v1/provider/orders/${o(1)}`, u.pedro))).open).toBe(false);
      expect((await chamar('POST', `/api/v1/provider/orders/${o(1)}/proposals`, u.pietra, proposta)).statusCode).toBe(400); // sem cadastro
    });

    it('retirar proposta: 204, libera nova proposta e respeita o dono', async () => {
      const criada = await chamar('POST', `/api/v1/provider/orders/${o(2)}/proposals`, u.paulo, proposta);
      expect(criada.statusCode).toBe(201);
      const id = criada.json().id;
      expect((await chamar('DELETE', `/api/v1/provider/proposals/${id}`, u.pedro)).statusCode).toBe(404);
      const retirada = await chamar('DELETE', `/api/v1/provider/proposals/${id}`, u.paulo);
      expect(retirada.statusCode).toBe(204);
      expect(retirada.body).toBe('');
      expect((await chamar('GET', `/api/v1/provider/proposals/${id}`, u.paulo)).statusCode).toBe(404);
      expect((await chamar('DELETE', `/api/v1/provider/proposals/${id}`, u.paulo)).statusCode).toBe(404);
      expect((await chamar('POST', `/api/v1/provider/orders/${o(2)}/proposals`, u.paulo, proposta)).statusCode).toBe(201);
    });

    it('o banco impede proposta duplicada e duas propostas escolhidas no mesmo pedido', async () => {
      await expect(pglite.exec(`insert into propostas (id_pedido, id_prestador, status, valor) values ('${o(1)}', '${u.paulo}', 'enviada', 1)`)).rejects.toThrow(/uq_propostas_pedido_prestador/);
      await expect(pglite.exec(`insert into propostas (id_pedido, id_prestador, status, valor) values ('${o(1)}', '${u.pietra}', 'escolhida', 1)`)).rejects.toThrow(/uq_propostas_escolhida_por_pedido/);
    });

    it('o script de unicidade pode ser reaplicado sem recriar catálogos ou perder o perfil', async () => {
      const pasta = join(import.meta.dirname, '..', 'db', 'scripts');
      for (const arquivo of ['017_alter_propostas_status_e_unicidade.sql']) {
        await pglite.exec(readFileSync(join(pasta, arquivo), 'utf8'));
      }
      expect((await pglite.query<{ n: number }>('select count(*)::int as n from especialidades')).rows[0]!.n).toBeGreaterThanOrEqual(6);
      expect((await corpoDe(chamar('GET', '/api/v1/provider/profile', u.paulo))).cities).toEqual(['Quixadá']);
    });
  });

  describe('oportunidades por especialidade do fornecedor', () => {
    const provider = randomUUID();
    const otherProvider = randomUUID();
    const missingProfile = randomUUID();
    const inactiveProvider = randomUUID();
    const orderIds = Array.from({ length: 12 }, () => randomUUID());
    const feed = '/api/v1/fornecedores/me/oportunidades';
    const search = '?search=OP-TEST';

    beforeAll(async () => {
      for (const [index, id] of [provider, otherProvider, missingProfile, inactiveProvider].entries()) {
        await database.query(`insert into users(id,name,email,role,is_active) values($1,'Fornecedor de teste',$2,'Prestador',$3)`, [id, `oportunidade${index}@test.invalid`, id !== inactiveProvider]);
      }
      for (const id of [provider, otherProvider, inactiveProvider]) {
        await database.query(`insert into fornecedores(id_usuario,tipo_pessoa,nome_exibicao,cidade_atuacao,uf_atuacao) values($1,'PF','Teste','Fortaleza','CE')`, [id]);
      }
      await database.query("insert into especialidades(codigo,nome,is_active) values('op_inativa','OP inativa',false)");
      await database.query(`insert into fornecedor_especialidades(id_usuario,codigo_especialidade) values ($1,'eletrica'),($1,'hidraulica'),($1,'op_inativa'),($2,'pintura'),($3,'eletrica')`, [provider, otherProvider, inactiveProvider]);
      const categories = ['Elétrica', 'eletrica', '  ELÉTRICA  ', 'HIDRAULICA', 'Pintura', 'Reformas', 'Elétrica', 'Elétrica', 'Elétrica', 'OP inativa', null, 'Elétrica'];
      for (let index = 0; index < categories.length; index++) {
        const scope = { titulo: `OP-TEST ${index}`, categoria: categories[index], localizacao: index === 5 ? 'Cidade distante, SP' : 'Fortaleza, CE', descricao: 'Descrição real', detalhes: 'Detalhes reais', especificacoes: 'Especificações reais', urgencia: 'Urgente', segredoInterno: 'não expor' };
        await database.query(`insert into pedidos(id,id_cliente,escopo,status,data_criacao) values($1,$2,$3::jsonb,$4,'2026-11-01T12:00:00Z')`,
          [orderIds[index], index === 11 ? provider : ids.cliente, JSON.stringify(scope), index === 6 ? 'em_andamento' : index === 7 ? 'concluido' : 'aberto']);
      }
      await database.query(`insert into propostas(id_pedido,id_prestador,status,valor) values($1,$2,'escolhida',100),($3,$2,'enviada',200),($3,$4,'visualizada',300)`, [orderIds[8], otherProvider, orderIds[0], provider]);
      await database.query(`insert into fotos_pedido(id_pedido,foto,descricao) values($1,'https://example.invalid/foto.jpg','Foto do cliente')`, [orderIds[0]]);
    });

    it('lista abertos compatíveis por especialidade e região, sem diferença de acentos', async () => {
      const response = await chamar('GET', `${feed}${search}`, provider);
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      const body = response.json();
      expect(body.totalItems).toBe(4);
      expect(body.totalPages).toBe(1);
      expect(body.items.map((item: { id: string }) => item.id).sort()).toEqual(orderIds.slice(0, 4).sort());
      expect(body.specialties.map((item: { codigo: string }) => item.codigo)).toEqual(['eletrica', 'hidraulica']);
      expect(body.items.find((item: { id: string }) => item.id === orderIds[0])).toMatchObject({ category: 'Elétrica', specialtyCode: 'eletrica', proposalsCount: 2 });
      expect(body.items.every((item: { location: string }) => item.location === 'Fortaleza, CE')).toBe(true);
    });

    it('pagina sem duplicatas e filtra por especialidade e busca literal', async () => {
      const first = (await chamar('GET', `${feed}${search}&pageSize=2`, provider)).json();
      const second = (await chamar('GET', `${feed}${search}&pageSize=2&page=2`, provider)).json();
      expect(first.totalItems).toBe(4);
      expect(first.totalPages).toBe(2);
      expect(new Set([...first.items, ...second.items].map((item: { id: string }) => item.id)).size).toBe(4);
      const category = (await chamar('GET', `${feed}${search}&category=hidraulica`, provider)).json();
      expect(category.totalItems).toBe(1);
      expect(category.items[0].id).toBe(orderIds[3]);
      expect((await chamar('GET', `${feed}${search}&category=pintura`, provider)).json().totalItems).toBe(0);
      expect((await chamar('GET', `${feed}?search=%25`, provider)).json().totalItems).toBe(0);
      const sorted = (await chamar('GET', `${feed}${search}&sort=proposals`, provider)).json();
      expect(sorted.items.at(-1).id).toBe(orderIds[0]);
    });

    it('excludeMine oculta pedidos já respondidos pelo fornecedor antes da paginação e dos totais', async () => {
      const all = (await chamar('GET', `${feed}${search}`, provider)).json();
      expect(all.totalItems).toBe(4);
      expect(all.items.find((item: { id: string }) => item.id === orderIds[0]).myProposalId).toEqual(expect.any(String));
      for (const value of ['true', 'TRUE']) {
        const mine = (await chamar('GET', `${feed}${search}&excludeMine=${value}`, provider)).json();
        expect(mine.totalItems).toBe(3);
        expect(mine.items.map((item: { id: string }) => item.id)).not.toContain(orderIds[0]);
        expect(mine.items.every((item: { myProposalId?: string }) => item.myProposalId === undefined)).toBe(true);
      }
      const paged = (await chamar('GET', `${feed}${search}&excludeMine=true&pageSize=2&page=2`, provider)).json();
      expect(paged).toMatchObject({ totalItems: 3, totalPages: 2 });
      expect(paged.items).toHaveLength(1);
      expect((await chamar('GET', `${feed}${search}&excludeMine=false`, provider)).json().totalItems).toBe(4);
      // A proposta de outro fornecedor no mesmo pedido não o oculta.
      expect((await chamar('GET', `${feed}${search}&excludeMine=true`, otherProvider)).json().items.map((item: { id: string }) => item.id)).toEqual([orderIds[4]]);
      expect((await chamar('GET', `${feed}${search}&excludeMine=talvez`, provider)).statusCode).toBe(400);
    });

    it('protege a listagem e usa as especialidades do sujeito do token', async () => {
      expect((await app.inject({ method: 'GET', url: feed })).statusCode).toBe(401);
      for (const id of [ids.cliente, ids.admin]) expect((await chamar('GET', feed, id)).statusCode).toBe(403);
      expect((await chamar('GET', feed, missingProfile)).statusCode).toBe(404);
      expect((await chamar('GET', feed, inactiveProvider)).statusCode).toBe(401);
      expect((await chamar('GET', `${feed}${search}`, otherProvider)).json().items.map((item: { id: string }) => item.id)).toEqual([orderIds[4]]);
      expect((await chamar('GET', `${feed}${search}&providerId=${otherProvider}`, provider)).statusCode).toBe(400);
      for (const query of ['page=0', 'pageSize=51', 'sort=anything']) expect((await chamar('GET', `${feed}?${query}`, provider)).statusCode).toBe(400);
    });

    it('mostra detalhes e fotos reais apenas enquanto o pedido está elegível, sem propostas ou dados privados', async () => {
      const detail = await chamar('GET', `${feed}/${orderIds[0]}`, provider);
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({ id: orderIds[0], description: 'Descrição real', details: 'Detalhes reais', specifications: 'Especificações reais', proposalsCount: 2, photos: [{ url: 'https://example.invalid/foto.jpg' }] });
      expect(detail.json()).not.toHaveProperty('scope');
      expect(detail.json()).not.toHaveProperty('proposals');
      expect(detail.json().client).toMatchObject({ name: 'Maria Cliente', ordersCount: expect.any(Number), completedOrdersCount: expect.any(Number) });
      expect(detail.json().client.completedOrdersCount).toBeGreaterThan(0);
      expect(Number.isFinite(Date.parse(detail.json().client.memberSince))).toBe(true);
      expect(Object.keys(detail.json().client).sort()).toEqual(['completedOrdersCount', 'memberSince', 'name', 'ordersCount']);
      expect(detail.body).not.toContain('segredoInterno');
      for (const id of [orderIds[4], orderIds[6], orderIds[7], orderIds[8], orderIds[9], orderIds[11], randomUUID(), 'invalid']) {
        expect((await chamar('GET', `${feed}/${id}`, provider)).statusCode).toBe(404);
      }
      await database.query("update pedidos set status='cancelado' where id=$1", [orderIds[0]]);
      expect((await chamar('GET', `${feed}/${orderIds[0]}`, provider)).statusCode).toBe(404);
    });

    it('retorna vazio e reavalia imediatamente especialidades alteradas ou desativadas', async () => {
      await database.query('delete from fornecedor_especialidades where id_usuario=$1', [otherProvider]);
      const empty = (await chamar('GET', `${feed}${search}`, otherProvider)).json();
      expect(empty).toMatchObject({ items: [], totalItems: 0, totalPages: 0, specialties: [] });
      await database.query("insert into fornecedor_especialidades(id_usuario,codigo_especialidade) values($1,'hidraulica')", [otherProvider]);
      expect((await chamar('GET', `${feed}${search}`, otherProvider)).json().items.map((item: { id: string }) => item.id)).toEqual([orderIds[3]]);
      // A specialty specific to this fixture can be disabled without affecting other tests.
      await database.query("update especialidades set is_active=true where codigo='op_inativa'");
      expect((await chamar('GET', `${feed}/${orderIds[9]}`, provider)).statusCode).toBe(200);
      await database.query("update especialidades set is_active=false where codigo='op_inativa'");
      expect((await chamar('GET', `${feed}/${orderIds[9]}`, provider)).statusCode).toBe(404);
    });
  });

  describe('envio de proposta com formulário e portfólio', () => {
    const provider = randomUUID();
    const otherProvider = randomUUID();
    const orderId = randomUUID();
    const closedId = randomUUID();
    const mismatchedId = randomUUID();
    const png = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
    const makeData = () => ({ requestId: randomUUID(), valueCents: 145000, deadline: '3 dias', startDate: '2099-01-01',
      description: 'Diagnóstico e reparo completo da instalação elétrica.', materials: 'Tomada e conduítes',
      guaranteePeriod: '90 dias', guaranteeType: 'Reexecução gratuita', guaranteeConditions: 'Cobre os serviços realizados.' });
    const url = (id: string = orderId) => `/api/v1/fornecedores/me/oportunidades/${id}/propostas`;
    const multipart = (data: unknown, files: { bytes: Buffer; type: string; name: string }[] = []) => {
      const boundary = `test-${randomUUID()}`;
      const chunks: Buffer[] = [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="proposal"\r\n\r\n${JSON.stringify(data)}\r\n`)];
      for (const file of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="portfolio"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`),file.bytes,Buffer.from('\r\n'));
      chunks.push(Buffer.from(`--${boundary}--\r\n`));
      return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
    };
    const send = async (data: unknown, files: { bytes: Buffer; type: string; name: string }[] = [], sub: string = provider, id: string = orderId) => {
      const payload = multipart(data, files);
      return app.inject({ method: 'POST', url: url(id), payload: payload.body,
        headers: { 'content-type': payload.contentType, authorization: `Bearer ${await token(sub)}` } });
    };
    beforeAll(async () => {
      for (const [index, id] of [provider, otherProvider].entries()) {
        await database.query(`insert into users(id,name,email,role,cpf) values($1,'Proponente',$2,'Prestador',$3)`, [id, `proponente${index}@test.invalid`, `9000000000${index}`]);
        await database.query(`insert into fornecedores(id_usuario,tipo_pessoa,nome_exibicao,cidade_atuacao,uf_atuacao) values($1,'PF','Teste','Fortaleza','CE')`, [id]);
        await database.query(`insert into fornecedor_especialidades(id_usuario,codigo_especialidade) values($1,'eletrica')`, [id]);
      }
      for (const id of [orderId, closedId, mismatchedId]) {
        await database.query(`insert into pedidos(id,id_cliente,escopo,status) values($1,$2,$3::jsonb,$4)`, [id, ids.cliente,
          JSON.stringify({ categoria: id === mismatchedId ? 'Pintura' : 'Elétrica', titulo: 'Teste de proposta', localizacao: 'Fortaleza, CE' }), id === closedId ? 'concluido' : 'aberto']);
      }
    });
    beforeEach(async () => { await database.query('delete from propostas where id_pedido=$1', [orderId]); });
    it('salva todos os campos e as URLs reais das fotos e permite consultar apenas a própria proposta', async () => {
      const data = makeData();
      const response = await send(data, [{ bytes: png, type: 'image/png', name: 'trabalho.png' }]);
      expect(response.statusCode, response.body).toBe(201);
      expect(response.json()).toMatchObject({ id: data.requestId, orderId, status: 'Sent', value: 1450, deadline: '3 dias', startDate: '2099-01-01', materials: data.materials,
        warranty: { period: '90 dias', type: 'Reexecução gratuita', conditions: data.guaranteeConditions }, portfolio: [{ name: 'trabalho.png', url: expect.stringContaining('/propostas/') }] });
      const [saved] = await database.query<{ [key: string]: unknown }>('select * from propostas where id=$1', [data.requestId]);
      expect(saved).toMatchObject({ id_pedido: orderId, id_prestador: provider, valor: 1450, materiais: data.materials, garantia_prazo: '90 dias', garantia_tipo: 'Reexecução gratuita', garantia_condicoes: data.guaranteeConditions });
      expect(saved!.garantia).toContain('90 dias');
      expect((await chamar('GET', response.headers.location as string, provider)).json()).toEqual(response.json());
      expect((await chamar('GET', response.headers.location as string, otherProvider)).statusCode).toBe(404);
    });
    it('edita e reenvia a mesma proposta, mantendo o portfólio, e bloqueia a edição do pedido mesmo após retirada', async () => {
      const data = makeData();
      const first = await send(data, [{ bytes: png, type: 'image/png', name: 'portfolio.png' }]);
      expect(first.statusCode).toBe(201);
      const detail = await chamar('GET', `/api/v1/fornecedores/me/oportunidades/${orderId}`, provider);
      expect(detail.json().myProposalId).toBe(data.requestId);
      const customerPatch = { categoria: 'Elétrica', descricao: 'Uma descrição atualizada do serviço.', localizacao: 'Fortaleza, CE' };
      expect((await chamar('PATCH', `/api/v1/orders/${orderId}`, ids.cliente, customerPatch)).statusCode).toBe(409);
      const { requestId, ...fields } = data;
      const endpoint = first.headers.location as string;
      await database.query("update propostas set status='visualizada' where id=$1", [requestId]);
      const changes = { ...fields, valueCents: 210000, materials: 'Lâmpadas', guaranteePeriod: '180 dias' };
      expect((await chamar('PATCH', endpoint, otherProvider, changes)).statusCode).toBe(404);
      const edited = await chamar('PATCH', endpoint, provider, changes);
      expect(edited.statusCode, edited.body).toBe(200);
      expect(edited.json()).toMatchObject({ id: requestId, value: 2100, materials: 'Lâmpadas',
        status: 'Sent', warranty: { period: '180 dias' }, portfolio: first.json().portfolio });
      expect((await chamar('GET', endpoint, provider)).json()).toEqual(edited.json());
      await database.query("update propostas set status='visualizada' where id=$1", [requestId]);
      const repeated = await chamar('PATCH', endpoint, provider, changes);
      expect(repeated.json()).toMatchObject({ id: requestId, value: 2100, status: 'Viewed' });
      await database.query('delete from propostas where id=$1', [requestId]);
      const order = await chamar('GET', `/api/v1/orders/${orderId}`, ids.cliente);
      expect(order.json()).toMatchObject({ receivedProposals: true, proposals: [] });
      expect((await chamar('PATCH', `/api/v1/orders/${orderId}`, ids.cliente, customerPatch)).statusCode).toBe(409);
    });

    it('repetir uma tentativa preserva a mesma proposta sem duplicar registro ou upload', async () => {
      const data = makeData();
      const before = armazenamento.enviados.length;
      const files = [{ bytes: png, type: 'image/png', name: 'portfolio.png' }];
      const first = await send(data, files);
      const second = await send(data, files);
      expect(first.statusCode).toBe(201);
      expect(second.json()).toEqual(first.json());
      expect(armazenamento.enviados.length - before).toBe(1);
      const [count] = await database.query<{ total: number }>('select count(*) as total from propostas where id=$1', [data.requestId]);
      expect(count?.total).toBe(1);
      expect((await send({ ...data, valueCents: 200000 }, files)).statusCode).toBe(409);
    });
    it('serializa envios concorrentes com o mesmo identificador sem duplicar a proposta', async () => {
      const data = makeData();
      const files = [{ bytes: png, type: 'image/png', name: 'concorrente.png' }];
      const results = await Promise.all([send(data, files), send(data, files)]);
      expect(results.map(result => result.statusCode)).toEqual([201,201]);
      expect(results[0]!.json()).toEqual(results[1]!.json());
      const [count] = await database.query<{ total: number }>('select count(*) as total from propostas where id=$1', [data.requestId]);
      expect(count?.total).toBe(1);
      const retainedPath = results[0]!.json().portfolio[0].url.split('/public/pedidos/')[1];
      expect(armazenamento.removidos).not.toContain(retainedPath);
    });
    it('impede usuários sem permissão, pedidos encerrados, especialidades diferentes e dados inválidos', async () => {
      const raw = multipart(makeData());
      expect((await app.inject({ method: 'POST', url: url(), payload: raw.body, headers: { 'content-type': raw.contentType } })).statusCode).toBe(401);
      expect((await send(makeData(), [], ids.cliente)).statusCode).toBe(403);
      expect((await send(makeData(), [], provider, closedId)).statusCode).toBe(404);
      expect((await send(makeData(), [], provider, mismatchedId)).statusCode).toBe(404);
      for (const invalid of [{ valueCents: 0 }, { valueCents: 1.5 }, { guaranteePeriod: '' }, { startDate: '2026-02-30' }, { startDate: '2000-01-01' }, { id_prestador: otherProvider }]) {
        expect((await send({ ...makeData(), ...invalid })).statusCode).toBe(400);
      }
      expect((await send(makeData(), [{ bytes: Buffer.from('not an image'), type: 'image/png', name: 'fake.png' }])).statusCode).toBe(400);
      expect((await send(makeData(), Array.from({ length: 6 }, () => ({ bytes: png, type: 'image/png', name: 'extra.png' })))).statusCode).toBe(413);
    });
  });

  it('health check responde sem autenticação', async () => {
    const resposta = await app.inject({ method: 'GET', url: '/health' });
    expect(resposta.statusCode).toBe(200);
    expect(resposta.json()).toEqual({ status: 'ok' });
  });

  describe('editar e cancelar pedido (#85)', () => {
    const e = {
      dono: '8a000000-0000-4000-8000-000000000001',
      outro: '8a000000-0000-4000-8000-000000000002',
      prestador: '8a000000-0000-4000-8000-0000000000a1'
    };
    const ped = (n: number) => `8b000000-0000-4000-8000-00000000000${n}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const corpoDe = async (resposta: Promise<{ json: () => unknown }>) => (await resposta).json() as any;
    const formulario = {
      titulo: 'Trocar o chuveiro',
      categoria: 'Elétrica',
      descricao: 'Chuveiro queimou e precisa de troca.',
      localizacao: 'Meireles, Fortaleza',
      urgencia: 'Alta',
      fotos: [{ url: 'https://exemplo.com/nova.jpg', descricao: 'Chuveiro' }]
    };

    beforeAll(async () => {
      await pglite.exec(`
        insert into users (id, name, email, role, cpf, created_at) values
          ('${e.dono}', 'Dono do Pedido', 'dono85@teste.com', 'Cliente', '85000000011', now()),
          ('${e.outro}', 'Outro Cliente', 'outro85@teste.com', 'Cliente', '85000000022', now()),
          ('${e.prestador}', 'Prestador 85', 'prest85@teste.com', 'Prestador', null, now());

        insert into pedidos (id, id_cliente, escopo, status) values
          ('${ped(1)}', '${e.dono}', '{"titulo":"Antigo","categoria":"Hidráulica","descricao":"Descrição antiga do pedido","localizacao":"Aldeota"}', 'aberto'),
          ('${ped(2)}', '${e.dono}', '{"titulo":"Com propostas"}', 'aberto'),
          ('${ped(3)}', '${e.dono}', '{"titulo":"Sem corpo"}', 'aberto'),
          ('${ped(4)}', '${e.dono}', '{"titulo":"Proposta aceita"}', 'aberto'),
          ('${ped(5)}', '${e.dono}', '{"titulo":"Em andamento"}', 'em_andamento'),
          ('${ped(6)}', '${e.dono}', '{"titulo":"Já cancelado"}', 'cancelado');

        insert into fotos_pedido (id, id_pedido, foto) values
          ('8c000000-0000-4000-8000-000000000001', '${ped(1)}', 'https://exemplo.com/antiga.jpg');

        insert into propostas (id, id_pedido, id_prestador, status, valor) values
          ('8d000000-0000-4000-8000-000000000001', '${ped(2)}', '${e.prestador}', 'enviada', 100),
          ('8d000000-0000-4000-8000-000000000002', '${ped(4)}', '${e.prestador}', 'escolhida', 200);
      `);
    });

    it('edita o pedido: troca campos e fotos, atualiza a data e só o dono altera', async () => {
      const corpo = { ...formulario };
      expect((await app.inject({ method: 'PATCH', url: `/api/v1/orders/${ped(1)}`, payload: corpo })).statusCode).toBe(401);
      expect((await chamar('PATCH', `/api/v1/orders/${ped(1)}`, e.outro, corpo)).statusCode).toBe(404);
      expect((await chamar('PATCH', '/api/v1/orders/abc', e.dono, corpo)).statusCode).toBe(404);
      expect((await chamar('PATCH', `/api/v1/orders/${ped(1)}`, e.dono, { ...corpo, descricao: 'curta' })).statusCode).toBe(400);
      expect((await chamar('PATCH', `/api/v1/orders/${ped(1)}`, e.dono, { ...corpo, fotos: Array(5).fill(corpo.fotos[0]) })).statusCode).toBe(400);

      const resposta = await chamar('PATCH', `/api/v1/orders/${ped(1)}`, e.dono, corpo);
      expect(resposta.statusCode).toBe(200);
      const pedido = resposta.json();
      expect(pedido).toMatchObject({
        id: ped(1), title: 'Trocar o chuveiro', category: 'Elétrica', location: 'Meireles, Fortaleza',
        description: 'Chuveiro queimou e precisa de troca.', status: 'Pending'
      });
      expect(pedido.scope).toMatchObject({ urgencia: 'Alta' });
      expect(pedido.updatedAt).toEqual(expect.any(String));
      expect(pedido.photos.map((f: { url: string }) => f.url)).toEqual(['https://exemplo.com/nova.jpg']);
      expect(pedido.cancellationReason).toBeUndefined();

      // Sem fotos no corpo, as fotos anteriores são removidas.
      const semFotos = await chamar('PATCH', `/api/v1/orders/${ped(1)}`, e.dono, { ...corpo, fotos: [] });
      expect(semFotos.json().photos).toEqual([]);
    });

    it('recusa a edição quando o pedido não está aberto ou já tem proposta aceita', async () => {
      for (const n of [4, 5, 6]) {
        const resposta = await chamar('PATCH', `/api/v1/orders/${ped(n)}`, e.dono, formulario);
        expect(resposta.statusCode).toBe(409);
      }
      expect((await chamar('PATCH', `/api/v1/orders/${ped(4)}`, e.dono, formulario)).json().detail).toContain('proposta já foi aceita');
      expect((await chamar('PATCH', `/api/v1/orders/${ped(5)}`, e.dono, formulario)).json().detail).toContain('em andamento');
      const intacto = await corpoDe(chamar('GET', `/api/v1/orders/${ped(4)}`, e.dono));
      expect(intacto.title).toBe('Proposta aceita');
    });

    it('cancela com motivo, libera as propostas pendentes e mostra o pedido como Cancelled', async () => {
      const antes = (await corpoDe(chamar('GET', '/api/v1/home/summary', e.dono))).orders;

      expect((await app.inject({ method: 'POST', url: `/api/v1/orders/${ped(2)}/cancel`, payload: {} })).statusCode).toBe(401);
      expect((await chamar('POST', `/api/v1/orders/${ped(2)}/cancel`, e.outro, {})).statusCode).toBe(404);
      expect((await chamar('POST', `/api/v1/orders/${ped(2)}/cancel`, e.dono, { reason: 'x'.repeat(501) })).statusCode).toBe(400);

      const resposta = await chamar('POST', `/api/v1/orders/${ped(2)}/cancel`, e.dono, { reason: '  Resolvi por conta própria  ' });
      expect(resposta.statusCode).toBe(200);
      const pedido = resposta.json();
      expect(pedido).toMatchObject({ status: 'Cancelled', cancellationReason: 'Resolvi por conta própria' });
      expect(pedido.proposals.map((p: { status: string }) => p.status)).toEqual(['NotChosen']);
      expect(pedido.updatedAt).toEqual(expect.any(String));

      const depois = (await corpoDe(chamar('GET', '/api/v1/home/summary', e.dono))).orders;
      expect(depois.cancelled).toBe(antes.cancelled + 1);
      expect(depois.pending).toBe(antes.pending - 1);

      const repetido = await chamar('POST', `/api/v1/orders/${ped(2)}/cancel`, e.dono, {});
      expect(repetido.statusCode).toBe(409);
      expect((await chamar('PATCH', `/api/v1/orders/${ped(2)}`, e.dono, formulario)).statusCode).toBe(409);
    });

    it('cancela sem corpo nem motivo e recusa quando há proposta aceita ou serviço em andamento', async () => {
      const semCorpo = await app.inject({
        method: 'POST', url: `/api/v1/orders/${ped(3)}/cancel`,
        headers: { authorization: `Bearer ${await token(e.dono)}` }
      });
      expect(semCorpo.statusCode).toBe(200);
      expect(semCorpo.json()).toMatchObject({ status: 'Cancelled' });
      expect(semCorpo.json().cancellationReason).toBeUndefined();

      expect((await chamar('POST', `/api/v1/orders/${ped(4)}/cancel`, e.dono, {})).statusCode).toBe(409);
      expect((await chamar('POST', `/api/v1/orders/${ped(5)}/cancel`, e.dono, {})).statusCode).toBe(409);
      expect((await corpoDe(chamar('GET', `/api/v1/orders/${ped(4)}`, e.dono))).status).toBe('Pending');
      expect((await corpoDe(chamar('GET', `/api/v1/orders/${ped(5)}`, e.dono))).status).toBe('InProgress');
    });
  });

  describe('alertas de propostas novas (#90)', () => {
    const n = {
      dono: '9e000000-0000-4000-8000-000000000001',
      outro: '9e000000-0000-4000-8000-000000000002',
      ana: '9e000000-0000-4000-8000-0000000000a1',
      bruno: '9e000000-0000-4000-8000-0000000000b2'
    };
    const ped = (x: number) => `9f000000-0000-4000-8000-00000000000${x}`;
    const prop = (x: number) => `9f100000-0000-4000-8000-00000000000${x}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const corpoDe = async (resposta: Promise<{ json: () => unknown }>) => (await resposta).json() as any;

    beforeAll(async () => {
      await pglite.exec(`
        insert into users (id, name, email, role, cpf, created_at) values
          ('${n.dono}', 'Dono Alertas', 'dono90@teste.com', 'Cliente', '90000000011', now()),
          ('${n.outro}', 'Outro Alertas', 'outro90@teste.com', 'Cliente', '90000000022', now()),
          ('${n.ana}', 'Ana Eletricista', 'ana90@teste.com', 'Prestador', null, now()),
          ('${n.bruno}', 'Bruno Pedreiro', 'bruno90@teste.com', 'Prestador', null, now());

        insert into pedidos (id, id_cliente, escopo, status) values
          ('${ped(1)}', '${n.dono}', '{"titulo":"Trocar chuveiro"}', 'aberto'),
          ('${ped(2)}', '${n.dono}', '{"categoria":"Hidráulica"}', 'aberto'),
          ('${ped(3)}', '${n.dono}', '{"titulo":"Cancelado"}', 'cancelado'),
          ('${ped(4)}', '${n.dono}', '{"titulo":"Em andamento"}', 'em_andamento'),
          ('${ped(5)}', '${n.outro}', '{"titulo":"Pedido do outro"}', 'aberto');

        insert into propostas (id, id_pedido, id_prestador, status, valor, data_criacao) values
          ('${prop(1)}', '${ped(1)}', '${n.ana}', 'enviada', 300, '2026-11-01T10:00:00Z'),
          ('${prop(2)}', '${ped(1)}', '${n.bruno}', 'visualizada', 250, '2026-11-02T10:00:00Z'),
          ('${prop(3)}', '${ped(2)}', '${n.ana}', 'enviada', 500.5, '2026-11-03T10:00:00Z'),
          ('${prop(4)}', '${ped(3)}', '${n.ana}', 'enviada', 100, '2026-11-04T10:00:00Z'),
          ('${prop(5)}', '${ped(4)}', '${n.ana}', 'escolhida', 100, '2026-11-05T10:00:00Z'),
          ('${prop(6)}', '${ped(5)}', '${n.bruno}', 'enviada', 100, '2026-11-06T10:00:00Z');
      `);
    });

    it('lista só as propostas enviadas e ainda não abertas de pedidos abertos do cliente, a mais recente primeiro', async () => {
      expect((await app.inject({ method: 'GET', url: '/api/v1/proposals/unviewed' })).statusCode).toBe(401);

      const corpo = await corpoDe(chamar('GET', '/api/v1/proposals/unviewed', n.dono));
      expect(corpo.total).toBe(2);
      expect(corpo.items).toEqual([
        { id: prop(3), orderId: ped(2), orderTitle: 'Hidráulica', providerName: 'Ana Eletricista', value: 500.5, createdAt: '2026-11-03T10:00:00.000Z' },
        { id: prop(1), orderId: ped(1), orderTitle: 'Trocar chuveiro', providerName: 'Ana Eletricista', value: 300, createdAt: '2026-11-01T10:00:00.000Z' }
      ]);

      const doOutro = await corpoDe(chamar('GET', '/api/v1/proposals/unviewed', n.outro));
      expect(doOutro.items.map((i: { id: string }) => i.id)).toEqual([prop(6)]);
    });

    it('o limite corta a lista mas não o total, e valores inválidos são recusados', async () => {
      const corpo = await corpoDe(chamar('GET', '/api/v1/proposals/unviewed?limit=1', n.dono));
      expect(corpo.total).toBe(2);
      expect(corpo.items.map((i: { id: string }) => i.id)).toEqual([prop(3)]);
      for (const limite of ['0', '21', 'abc']) {
        expect((await chamar('GET', `/api/v1/proposals/unviewed?limit=${limite}`, n.dono)).statusCode).toBe(400);
      }
    });

    it('abrir o detalhe da proposta tira ela da lista e do total', async () => {
      expect((await chamar('GET', `/api/v1/orders/${ped(2)}/proposals/${prop(3)}`, n.dono)).statusCode).toBe(200);
      const corpo = await corpoDe(chamar('GET', '/api/v1/proposals/unviewed', n.dono));
      expect(corpo.total).toBe(1);
      expect(corpo.items.map((i: { id: string }) => i.id)).toEqual([prop(1)]);

      expect((await chamar('GET', `/api/v1/orders/${ped(1)}/proposals/${prop(1)}`, n.dono)).statusCode).toBe(200);
      expect(await corpoDe(chamar('GET', '/api/v1/proposals/unviewed', n.dono))).toEqual({ total: 0, items: [] });
    });
  });

  describe('contrato de prestação de serviços (#95)', () => {
    const k = {
      cliente: 'a1000000-0000-4000-8000-000000000001',
      outro: 'a1000000-0000-4000-8000-000000000002',
      ana: 'a1000000-0000-4000-8000-0000000000a1',
      bruno: 'a1000000-0000-4000-8000-0000000000b2'
    };
    const ped = (x: number) => `a2000000-0000-4000-8000-00000000000${x}`;
    const prop = { ana: 'a3000000-0000-4000-8000-0000000000a1', bruno: 'a3000000-0000-4000-8000-0000000000b2', antiga: 'a3000000-0000-4000-8000-0000000000c3' };
    const urlCliente = (x: number, resto = '') => `/api/v1/orders/${ped(x)}/contract${resto}`;
    const urlPrestador = (proposta: string, resto = '') => `/api/v1/provider/proposals/${proposta}/contract${resto}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const corpoDe = async (resposta: Promise<{ json: () => unknown }>) => (await resposta).json() as any;
    const hash = (texto: string) => createHash('sha256').update(texto, 'utf8').digest('hex');

    beforeAll(async () => {
      await pglite.exec(`
        insert into users (id, name, email, role, cpf, created_at) values
          ('${k.cliente}', 'Maria Contratante', 'maria95@teste.com', 'Cliente', '95000000011', now()),
          ('${k.outro}', 'Outro Contratante', 'outro95@teste.com', 'Cliente', '95000000022', now()),
          ('${k.ana}', 'Ana Eletricista', 'ana95@teste.com', 'Prestador', '95000000033', now()),
          ('${k.bruno}', 'Bruno Pedreiro', 'bruno95@teste.com', 'Prestador', '95000000044', now());

        insert into pedidos (id, id_cliente, escopo, status) values
          ('${ped(1)}', '${k.cliente}', '{"titulo":"Trocar o chuveiro","categoria":"Elétrica","descricao":"Chuveiro queimou e precisa de troca","localizacao":"Meireles, Fortaleza","especificacoes":"Trocar e testar"}', 'aberto'),
          ('${ped(2)}', '${k.cliente}', '{"titulo":"Pedido antigo"}', 'aberto');

        insert into propostas (id, id_pedido, id_prestador, status, valor, prazo, prazo_dias, descricao, garantia, garantia_condicoes) values
          ('${prop.ana}', '${ped(1)}', '${k.ana}', 'enviada', 800.00, '5 dias úteis', 5, 'Instalação completa', '90 dias', 'Não cobre mau uso'),
          ('${prop.bruno}', '${ped(1)}', '${k.bruno}', 'enviada', 700.00, '3 dias', 3, null, '30 dias', null),
          -- aceita antes de existir a tabela de contratos: o contrato é gerado na primeira consulta
          ('${prop.antiga}', '${ped(2)}', '${k.ana}', 'escolhida', 250.00, '2 dias', 2, null, '60 dias', null);
      `);
    });

    it('sem proposta aceita não há contrato, e só o contratante dono do pedido o consulta depois', async () => {
      expect((await chamar('GET', urlCliente(1), k.cliente)).statusCode).toBe(404);
      expect((await chamar('GET', urlPrestador(prop.ana), k.ana)).statusCode).toBe(404);

      expect((await chamar('POST', `/api/v1/orders/${ped(1)}/proposals/${prop.ana}/accept`, k.cliente)).statusCode).toBe(200);

      expect((await app.inject({ method: 'GET', url: urlCliente(1) })).statusCode).toBe(401);
      expect((await chamar('GET', urlCliente(1), k.outro)).statusCode).toBe(404);
      expect((await chamar('GET', '/api/v1/orders/abc/contract', k.cliente)).statusCode).toBe(404);
    });

    it('o aceite gera o contrato com os dados da proposta, o hash do texto e o documento mascarado', async () => {
      const contrato = await corpoDe(chamar('GET', urlCliente(1), k.cliente));
      expect(contrato).toMatchObject({
        orderId: ped(1), proposalId: prop.ana, status: 'Pending', value: 800,
        customerName: 'Maria Contratante', providerName: 'Ana Eletricista', templateVersion: '2026-11-v1'
      });
      expect(contrato.customerSignedAt).toBeUndefined();
      expect(contrato.providerSignedAt).toBeUndefined();
      expect(contrato.textHash).toBe(hash(contrato.text));
      expect(contrato.text).toContain('CONTRATANTE: Maria Contratante, CPF ***.000.000-**.');
      expect(contrato.text).toContain('PRESTADOR: Ana Eletricista, CPF ***.000.000-**.');
      expect(contrato.text).toContain('o serviço "Trocar o chuveiro" (Elétrica), no local Meireles, Fortaleza');
      expect(contrato.text).toMatch(/O valor total do serviço é de R\$\s?800,00\./);
      expect(contrato.text).toContain('Prazo de execução: 5 dias úteis');
      expect(contrato.text).toContain('Garantia do serviço: 90 dias.');
      expect(contrato.text).toContain('Condições da garantia: Não cobre mau uso');
      expect(contrato.text).not.toContain('95000000011');

      // A mesma consulta devolve o mesmo contrato, sem gerar outro.
      expect((await corpoDe(chamar('GET', urlCliente(1), k.cliente))).id).toBe(contrato.id);
      expect((await pglite.query(`select count(*)::int as n from contratos where id_pedido = '${ped(1)}'`)).rows).toEqual([{ n: 1 }]);
    });

    it('o prestador escolhido vê o mesmo contrato; outro prestador e o contratante nessa rota não', async () => {
      const doCliente = await corpoDe(chamar('GET', urlCliente(1), k.cliente));
      const doPrestador = await corpoDe(chamar('GET', urlPrestador(prop.ana), k.ana));
      expect(doPrestador).toEqual(doCliente);

      expect((await chamar('GET', urlPrestador(prop.ana), k.bruno)).statusCode).toBe(404);
      expect((await chamar('GET', urlPrestador(prop.bruno), k.bruno)).statusCode).toBe(404);
      expect((await chamar('GET', urlPrestador(prop.ana), k.cliente)).statusCode).toBe(403);
    });

    it('as duas partes assinam: Pending até a segunda assinatura, depois Signed, com data e IP registrados', async () => {
      const { textHash } = await corpoDe(chamar('GET', urlCliente(1), k.cliente));

      expect((await chamar('POST', urlCliente(1, '/sign'), k.cliente, {})).statusCode).toBe(400);
      expect((await chamar('POST', urlCliente(1, '/sign'), k.cliente, { textHash: 'abc' })).statusCode).toBe(400);
      const outroTexto = await chamar('POST', urlCliente(1, '/sign'), k.cliente, { textHash: 'f'.repeat(64) });
      expect(outroTexto.statusCode).toBe(409);
      expect(outroTexto.json().detail).toContain('não é mais o que você leu');
      expect((await chamar('POST', urlCliente(1, '/sign'), k.outro, { textHash })).statusCode).toBe(404);
      expect((await chamar('POST', urlPrestador(prop.ana, '/sign'), k.bruno, { textHash })).statusCode).toBe(404);

      const doCliente = await chamar('POST', urlCliente(1, '/sign'), k.cliente, { textHash: textHash.toUpperCase() });
      expect(doCliente.statusCode).toBe(200);
      expect(doCliente.json()).toMatchObject({ status: 'Pending', customerSignedAt: expect.any(String) });
      expect(doCliente.json().providerSignedAt).toBeUndefined();

      // O prestador já vê que o contratante assinou, e o contratante não assina duas vezes.
      expect((await corpoDe(chamar('GET', urlPrestador(prop.ana), k.ana))).customerSignedAt).toEqual(expect.any(String));
      const repetido = await chamar('POST', urlCliente(1, '/sign'), k.cliente, { textHash });
      expect(repetido.statusCode).toBe(409);
      expect(repetido.json().detail).toBe('Você já assinou este contrato.');

      const doPrestador = await chamar('POST', urlPrestador(prop.ana, '/sign'), k.ana, { textHash });
      expect(doPrestador.statusCode).toBe(200);
      expect(doPrestador.json()).toMatchObject({ status: 'Signed', customerSignedAt: expect.any(String), providerSignedAt: expect.any(String) });
      expect((await chamar('POST', urlPrestador(prop.ana, '/sign'), k.ana, { textHash })).statusCode).toBe(409);
      expect((await corpoDe(chamar('GET', urlCliente(1), k.cliente))).status).toBe('Signed');

      const registro = (await pglite.query<{ cliente: string | null; prestador: string | null; status: string }>(
        `select assinatura_cliente_ip as cliente, assinatura_prestador_ip as prestador, status from contratos where id_pedido = '${ped(1)}'`
      )).rows[0]!;
      expect(registro.status).toBe('assinado');
      expect(registro.cliente).toBeTruthy();
      expect(registro.prestador).toBeTruthy();
    });

    it('quem assina primeiro pode ser o prestador, e a proposta aceita antes da tabela ganha o contrato na primeira consulta', async () => {
      const gerado = await corpoDe(chamar('GET', urlCliente(2), k.cliente));
      expect(gerado).toMatchObject({ proposalId: prop.antiga, status: 'Pending', value: 250 });
      expect(gerado.text).toContain('Prazo de execução: 2 dias');
      expect(gerado.text).toContain('Garantia do serviço: 60 dias.');

      const doPrestador = await chamar('POST', urlPrestador(prop.antiga, '/sign'), k.ana, { textHash: gerado.textHash });
      expect(doPrestador.json()).toMatchObject({ status: 'Pending', providerSignedAt: expect.any(String) });
      expect(doPrestador.json().customerSignedAt).toBeUndefined();

      const completo = await chamar('POST', urlCliente(2, '/sign'), k.cliente, { textHash: gerado.textHash });
      expect(completo.json().status).toBe('Signed');
    });
  });

  describe('pagamento por Pix (#96)', () => {
    const g = {
      cliente: 'b1000000-0000-4000-8000-000000000001',
      outro: 'b1000000-0000-4000-8000-000000000002',
      ana: 'b1000000-0000-4000-8000-0000000000a1'
    };
    const ped = (x: number) => `b2000000-0000-4000-8000-00000000000${x}`;
    const prop = (x: number) => `b3000000-0000-4000-8000-00000000000${x}`;
    const url = (x: number, resto = '') => `/api/v1/orders/${ped(x)}/payment${resto}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const corpoDe = async (resposta: Promise<{ json: () => unknown }>) => (await resposta).json() as any;
    const assinar = (texto: string) => createHmac('sha256', chavePublicaAbacatePay).update(texto).digest('base64');
    const webhook = (externalId: string, status = 'PAID') => {
      const corpo = JSON.stringify({ event: 'transparent.completed', data: { transparent: { id: externalId, status } } });
      return app.inject({
        method: 'POST',
        url: '/api/v1/webhooks/abacatepay',
        headers: { 'content-type': 'application/json', 'x-webhook-secret': segredoWebhook, 'x-webhook-signature': assinar(corpo) },
        payload: corpo
      });
    };
    // Estagio no detalhe e na lista (Seus Pedidos), que precisam concordar.
    const estagios = async (x: number, sub = g.cliente) => {
      const detalhe = await corpoDe(chamar('GET', `/api/v1/orders/${ped(x)}`, sub));
      const lista = await corpoDe(chamar('GET', '/api/v1/orders?pageSize=50', sub));
      const item = lista.items.find((i: { id: string }) => i.id === ped(x));
      expect(item.stage).toBe(detalhe.stage);
      return detalhe.stage as string | undefined;
    };
    const statusPedido = async (x: number) => (await pglite.query<{ status: string }>(`select status from pedidos where id = '${ped(x)}'`)).rows[0]!.status;

    // Aceita a proposta e leva o contrato ate Signed (as duas partes assinam).
    async function contratoAssinado(x: number, assinaTudo = true) {
      expect((await chamar('POST', `/api/v1/orders/${ped(x)}/proposals/${prop(x)}/accept`, g.cliente)).statusCode).toBe(200);
      const { textHash } = await corpoDe(chamar('GET', `/api/v1/orders/${ped(x)}/contract`, g.cliente));
      expect((await chamar('POST', `/api/v1/orders/${ped(x)}/contract/sign`, g.cliente, { textHash })).statusCode).toBe(200);
      if (assinaTudo) {
        expect((await chamar('POST', `/api/v1/provider/proposals/${prop(x)}/contract/sign`, g.ana, { textHash })).statusCode).toBe(200);
      }
    }

    beforeAll(async () => {
      await pglite.exec(`
        insert into users (id, name, email, role, cpf, created_at) values
          ('${g.cliente}', 'Maria Pagadora', 'maria96@teste.com', 'Cliente', '96000000011', now()),
          ('${g.outro}', 'Outro Cliente', 'outro96@teste.com', 'Cliente', '96000000022', now()),
          ('${g.ana}', 'Ana Prestadora', 'ana96@teste.com', 'Prestador', '96000000033', now());
        insert into pedidos (id, id_cliente, escopo, status) values
          ('${ped(1)}', '${g.cliente}', '{"titulo":"Pintar a sala","categoria":"Pintura","descricao":"Pintura completa da sala"}', 'aberto'),
          ('${ped(2)}', '${g.cliente}', '{"titulo":"Trocar tomadas","categoria":"Elétrica","descricao":"Trocar tomadas da cozinha"}', 'aberto'),
          ('${ped(3)}', '${g.cliente}', '{"titulo":"Pedido sem aceite"}', 'aberto');
        insert into propostas (id, id_pedido, id_prestador, status, valor, prazo, prazo_dias) values
          ('${prop(1)}', '${ped(1)}', '${g.ana}', 'enviada', 800.00, '5 dias', 5),
          ('${prop(2)}', '${ped(2)}', '${g.ana}', 'enviada', 199.90, '2 dias', 2);
      `);
    });

    it('não há pagamento antes do contrato; contrato só do contratante assinado não libera a cobrança', async () => {
      expect((await app.inject({ method: 'POST', url: url(1) })).statusCode).toBe(401);
      expect((await chamar('POST', url(3), g.cliente)).statusCode).toBe(404);
      expect((await chamar('GET', url(1), g.cliente)).statusCode).toBe(404);

      expect(await estagios(1)).toBeUndefined();
      await contratoAssinado(1, false);
      expect(await estagios(1)).toBe('AwaitingSignatures');
      const antes = await chamar('POST', url(1), g.cliente);
      expect(antes.statusCode).toBe(409);
      expect(antes.json().detail).toContain('duas partes assinarem');
      expect((await pglite.query('select count(*)::int as n from pagamentos')).rows).toEqual([{ n: 0 }]);
    });

    it('com as duas assinaturas gera o Pix (R$ 800,00 em centavos), e repetir devolve o mesmo sem cobrar de novo', async () => {
      const { textHash } = await corpoDe(chamar('GET', `/api/v1/orders/${ped(1)}/contract`, g.cliente));
      expect((await chamar('POST', `/api/v1/provider/proposals/${prop(1)}/contract/sign`, g.ana, { textHash })).statusCode).toBe(200);

      expect(await estagios(1)).toBe('AwaitingPayment');
      const primeiro = await chamar('POST', url(1), g.cliente);
      expect(primeiro.statusCode).toBe(200);
      expect(primeiro.json()).toMatchObject({ orderId: ped(1), method: 'Pix', status: 'Pending', amount: 800, testMode: true, qrCodeBase64: 'data:image/png;base64,AAAA' });
      expect(primeiro.json().brCode).toContain('pix-teste');
      expect(gateway.criadas.at(-1)).toMatchObject({ valorCentavos: 80000 });
      const cobrancasAntes = gateway.criadas.length;

      const repetido = await chamar('POST', url(1), g.cliente);
      expect(repetido.json().id).toBe(primeiro.json().id);
      expect(gateway.criadas).toHaveLength(cobrancasAntes);

      // Só o dono vê a cobrança; a leitura não pode ser cacheada.
      expect((await chamar('GET', url(1), g.outro)).statusCode).toBe(404);
      expect((await chamar('POST', url(1), g.outro)).statusCode).toBe(404);
      const leitura = await chamar('GET', url(1), g.cliente);
      expect(leitura.json()).toEqual(primeiro.json());
      expect(leitura.headers['cache-control']).toBe('no-store,no-cache');
      expect(await statusPedido(1)).toBe('aberto');
    });

    it('dois pedidos simultâneos de Pix resultam em uma única cobrança viva', async () => {
      await contratoAssinado(2);
      const respostas = await Promise.all([chamar('POST', url(2), g.cliente), chamar('POST', url(2), g.cliente)]);
      expect(respostas.map(r => r.statusCode)).toEqual([200, 200]);
      expect((await pglite.query(`select count(*)::int as n from pagamentos where id_pedido = '${ped(2)}' and status = 'pendente'`)).rows).toEqual([{ n: 1 }]);
      expect(respostas[0]!.json().id).toBe(respostas[1]!.json().id);
      expect(respostas[0]!.json().amount).toBe(199.9);
    });

    it('a simulação paga o Pix, o pedido vira InProgress e não dá para cobrar nem simular de novo', async () => {
      const cobranca = await corpoDe(chamar('GET', url(1), g.cliente));
      expect((await chamar('POST', url(1, '/simulate'), g.outro)).statusCode).toBe(404);

      const pago = await chamar('POST', url(1, '/simulate'), g.cliente);
      expect(pago.statusCode).toBe(200);
      expect(pago.json()).toMatchObject({ id: cobranca.id, status: 'Paid', paidAt: expect.any(String) });
      expect(await statusPedido(1)).toBe('em_andamento');
      expect((await corpoDe(chamar('GET', `/api/v1/orders/${ped(1)}`, g.cliente))).status).toBe('InProgress');
      // Pago, o estagio some: o proprio status (InProgress) diz onde o pedido esta.
      expect(await estagios(1)).toBeUndefined();

      expect((await chamar('POST', url(1), g.cliente)).json().detail).toContain('já foi pago');
      expect((await chamar('POST', url(1, '/simulate'), g.cliente)).statusCode).toBe(409);
      expect((await chamar('GET', url(1), g.cliente)).json().status).toBe('Paid');
    });

    it('o webhook confirma o pagamento sem passar pela simulação, é idempotente e ignora cobrança desconhecida', async () => {
      const externo = (await pglite.query<{ id_externo: string }>(`select id_externo from pagamentos where id_pedido = '${ped(2)}'`)).rows[0]!.id_externo;

      expect((await webhook(externo)).statusCode).toBe(200);
      expect((await webhook(externo)).statusCode).toBe(200);
      expect((await webhook('pix_char_que_nao_existe')).statusCode).toBe(200);
      expect(await statusPedido(2)).toBe('em_andamento');
      expect((await chamar('GET', url(2), g.cliente)).json()).toMatchObject({ status: 'Paid' });
      expect((await pglite.query(`select count(*)::int as n from pagamentos where id_pedido = '${ped(2)}' and status = 'pago'`)).rows).toEqual([{ n: 1 }]);
    });

    it('o contratante conclui o serviço pago e só então pode avaliá-lo', async () => {
      const concluir = (x: number, sub: string) => chamar('POST', `/api/v1/orders/${ped(x)}/complete`, sub);

      expect((await app.inject({ method: 'POST', url: `/api/v1/orders/${ped(1)}/complete` })).statusCode).toBe(401);
      expect((await chamar('POST', '/api/v1/orders/abc/complete', g.cliente)).statusCode).toBe(404);
      expect((await concluir(1, g.outro)).statusCode).toBe(404);

      // Sem pagamento (pedido aberto) nao conclui, e pedido em andamento ainda nao pode ser avaliado.
      const semPagar = await concluir(3, g.cliente);
      expect(semPagar.statusCode).toBe(409);
      expect(semPagar.json().detail).toContain('em andamento');
      expect((await chamar('POST', `/api/v1/orders/${ped(1)}/review`, g.cliente, { rating: 5 })).statusCode).toBe(400);

      const concluido = await concluir(1, g.cliente);
      expect(concluido.statusCode).toBe(200);
      expect(concluido.json()).toMatchObject({ id: ped(1), status: 'Completed' });
      expect(concluido.json().stage).toBeUndefined();
      expect(concluido.headers['cache-control']).toBe('no-store,no-cache');
      expect((await concluir(1, g.cliente)).statusCode).toBe(409);
      // O pagamento segue registrado como pago.
      expect((await chamar('GET', url(1), g.cliente)).json().status).toBe('Paid');

      expect((await chamar('POST', `/api/v1/orders/${ped(1)}/review`, g.cliente, { rating: 5, comment: 'Serviço excelente' })).statusCode).toBe(201);
    });

    it('Pix pago depois de expirar vale: a cobrança nova pendente é cancelada e o pedido segue', async () => {
      const dono = g.cliente;
      const pedidoNovo = 'b2000000-0000-4000-8000-0000000000f4';
      const propostaNova = 'b3000000-0000-4000-8000-0000000000f4';
      await pglite.exec(`
        insert into pedidos (id, id_cliente, escopo, status) values ('${pedidoNovo}', '${dono}', '{"titulo":"Pedido que expira"}', 'aberto');
        insert into propostas (id, id_pedido, id_prestador, status, valor, prazo, prazo_dias) values ('${propostaNova}', '${pedidoNovo}', '${g.ana}', 'enviada', 120.00, '1 dia', 1);
      `);
      expect((await chamar('POST', `/api/v1/orders/${pedidoNovo}/proposals/${propostaNova}/accept`, dono)).statusCode).toBe(200);
      const { textHash } = await corpoDe(chamar('GET', `/api/v1/orders/${pedidoNovo}/contract`, dono));
      await chamar('POST', `/api/v1/orders/${pedidoNovo}/contract/sign`, dono, { textHash });
      await chamar('POST', `/api/v1/provider/proposals/${propostaNova}/contract/sign`, g.ana, { textHash });

      const primeira = await corpoDe(chamar('POST', `/api/v1/orders/${pedidoNovo}/payment`, dono));
      const externoAntigo = (await pglite.query<{ id_externo: string }>(`select id_externo from pagamentos where id = '${primeira.id}'`)).rows[0]!.id_externo;
      gateway.statusPorId.set(externoAntigo, 'EXPIRED');
      expect((await chamar('GET', `/api/v1/orders/${pedidoNovo}/payment`, dono)).json().status).toBe('Expired');

      const segunda = await corpoDe(chamar('POST', `/api/v1/orders/${pedidoNovo}/payment`, dono));
      expect(segunda.status).toBe('Pending');
      expect(segunda.id).not.toBe(primeira.id);

      expect((await webhook(externoAntigo)).statusCode).toBe(200);
      const estados = (await pglite.query<{ id: string; status: string }>(`select id, status from pagamentos where id_pedido = '${pedidoNovo}' order by data_criacao`)).rows;
      expect(estados).toEqual([{ id: primeira.id, status: 'pago' }, { id: segunda.id, status: 'cancelado' }]);
      expect((await chamar('GET', `/api/v1/orders/${pedidoNovo}`, dono)).json().status).toBe('InProgress');
    });
  });

  describe('filtro da lista por estágio (#108)', () => {
    const h = { dono: 'c1000000-0000-4000-8000-000000000001', ana: 'c1000000-0000-4000-8000-0000000000a1' };
    const ped = (x: number) => `c2000000-0000-4000-8000-00000000000${x}`;
    const prop = (x: number) => `c3000000-0000-4000-8000-00000000000${x}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ids = async (query: string) => ((await (await chamar('GET', `/api/v1/orders${query}`, h.dono)).json()) as any).items.map((i: { id: string }) => i.id).sort();
    const contrato = (x: number, status: 'pendente' | 'assinado') =>
      `insert into contratos (id_pedido, id_proposta, id_cliente, id_prestador, versao_modelo, texto, texto_hash, valor, status, assinado_cliente_em, assinado_prestador_em)
       values ('${ped(x)}', '${prop(x)}', '${h.dono}', '${h.ana}', 'v', 't', repeat('a', 64), 100, '${status}', ${status === 'assinado' ? 'now()' : 'null'}, ${status === 'assinado' ? 'now()' : 'null'});`;

    beforeAll(async () => {
      await pglite.exec(`
        insert into users (id, name, email, role, cpf, created_at) values
          ('${h.dono}', 'Dono Filtro', 'dono108@teste.com', 'Cliente', '10800000011', now()),
          ('${h.ana}', 'Ana Filtro', 'ana108@teste.com', 'Prestador', '10800000033', now());
        insert into pedidos (id, id_cliente, escopo, status) values
          ('${ped(1)}', '${h.dono}', '{"titulo":"Aberto sem proposta"}', 'aberto'),
          ('${ped(2)}', '${h.dono}', '{"titulo":"Aberto com proposta enviada"}', 'aberto'),
          ('${ped(3)}', '${h.dono}', '{"titulo":"Aceito sem contrato ainda"}', 'aberto'),
          ('${ped(4)}', '${h.dono}', '{"titulo":"Aceito, contrato pendente"}', 'aberto'),
          ('${ped(5)}', '${h.dono}', '{"titulo":"Aceito, contrato assinado"}', 'aberto'),
          ('${ped(6)}', '${h.dono}', '{"titulo":"Em andamento"}', 'em_andamento'),
          ('${ped(7)}', '${h.dono}', '{"titulo":"Cancelado"}', 'cancelado');
        insert into propostas (id, id_pedido, id_prestador, status, valor, prazo, prazo_dias) values
          ('${prop(2)}', '${ped(2)}', '${h.ana}', 'enviada', 100, '1 dia', 1),
          ('${prop(3)}', '${ped(3)}', '${h.ana}', 'escolhida', 100, '1 dia', 1),
          ('${prop(4)}', '${ped(4)}', '${h.ana}', 'escolhida', 100, '1 dia', 1),
          ('${prop(5)}', '${ped(5)}', '${h.ana}', 'escolhida', 100, '1 dia', 1),
          ('${prop(6)}', '${ped(6)}', '${h.ana}', 'escolhida', 100, '1 dia', 1);
        ${contrato(4, 'pendente')}
        ${contrato(5, 'assinado')}
      `);
    });

    it('Open traz só os pedidos abertos sem proposta aceita, e a proposta apenas enviada não tira o pedido de Open', async () => {
      expect(await ids('?stage=Open')).toEqual([ped(1), ped(2)]);
    });

    it('AwaitingSignatures inclui o aceito sem contrato gerado ainda e o de contrato pendente', async () => {
      expect(await ids('?stage=AwaitingSignatures')).toEqual([ped(3), ped(4)]);
    });

    it('AwaitingPayment traz só o contrato assinado pelas duas partes', async () => {
      expect(await ids('?stage=AwaitingPayment')).toEqual([ped(5)]);
    });

    it('combina com o status, sem diferenciar maiúsculas, e estágio em pedido fora de Pending não existe', async () => {
      expect(await ids('?status=Pending&stage=Open')).toEqual([ped(1), ped(2)]);
      expect(await ids('?status=pending&stage=awaitingpayment')).toEqual([ped(5)]);
      expect(await ids('?status=InProgress&stage=AwaitingPayment')).toEqual([]);
      expect(await ids('?status=Cancelled&stage=Open')).toEqual([]);
      // Sem stage nada muda: todos os pedidos do usuário.
      expect(await ids('?pageSize=50')).toHaveLength(7);
    });

    it('a paginação conta só os pedidos do filtro', async () => {
      const pagina = (await chamar('GET', '/api/v1/orders?stage=AwaitingSignatures&pageSize=1', h.dono)).json();
      expect(pagina).toMatchObject({ totalItems: 2, totalPages: 2, page: 1, pageSize: 1 });
      expect(pagina.items).toHaveLength(1);
      expect((await chamar('GET', '/api/v1/orders?stage=AwaitingSignatures&pageSize=1&page=2', h.dono)).json().items).toHaveLength(1);
    });

    it('o filtro vale só para os pedidos do próprio usuário', async () => {
      const outro = randomUUID();
      await database.query("insert into users (id, name, email, role) values ($1, 'Outro 108', 'outro108@teste.com', 'Cliente')", [outro]);
      expect((await (await chamar('GET', '/api/v1/orders?stage=Open', outro)).json()).items).toEqual([]);
    });
  });

  describe('avaliação pós-serviço (#92)', () => {
    const outroAvaliador = randomUUID();
    beforeAll(async () => {
      await database.query("insert into users (id, name, email, role) values ($1, 'Outro avaliador', 'avaliador@teste.com', 'Cliente')", [outroAvaliador]);
    });
    it('protege autenticação, propriedade, status, prestador e entradas inválidas', async () => {
      expect((await app.inject({ method: 'POST', url: `/api/v1/orders/${pedido(3)}/review`, payload: { rating: 5 } })).statusCode).toBe(401);
      expect((await chamar('POST', `/api/v1/orders/${pedido(3)}/review`, outroAvaliador, { rating: 5 })).statusCode).toBe(404);
      expect((await chamar('POST', `/api/v1/orders/${pedido(1)}/review`, ids.cliente, { rating: 5 })).statusCode).toBe(400);
      expect((await chamar('POST', `/api/v1/orders/${pedido(3)}/review`, ids.cliente, { rating: 5 })).statusCode).toBe(409);
      for (const rating of [0, 6, 1.5, '5', null]) {
        expect((await chamar('POST', `/api/v1/orders/${pedido(3)}/review`, ids.cliente, { rating })).statusCode).toBe(400);
      }
      expect((await chamar('POST', `/api/v1/orders/${pedido(3)}/review`, ids.cliente, { rating: 5, comment: 'x'.repeat(2001) })).statusCode).toBe(400);
      expect((await chamar('GET', `/api/v1/orders/${pedido(3)}/review`, outroAvaliador)).statusCode).toBe(404);
    });

    it('persiste uma única avaliação mesmo com dois envios simultâneos e alimenta o resumo', async () => {
      const id = randomUUID();
      await database.query("insert into pedidos (id, id_cliente, status) values ($1, $2, 'concluido')", [id, ids.cliente]);
      await database.query("insert into propostas (id_pedido, id_prestador, status, valor) values ($1, $2, 'escolhida', 100)", [id, ids.prestador]);
      expect((await chamar('GET', `/api/v1/orders/${id}/review`, ids.cliente)).json()).toBeNull();
      const results = await Promise.all([1, 2].map(() => chamar('POST', `/api/v1/orders/${id}/review`, ids.cliente, { rating: 4, comment: '  Ótimo serviço  ' })));
      expect(results.map(r => r.statusCode).sort()).toEqual([201, 409]);
      const review = (await chamar('GET', `/api/v1/orders/${id}/review`, ids.cliente)).json();
      expect(review).toMatchObject({ orderId: id, providerId: ids.prestador, rating: 4, comment: 'Ótimo serviço' });
      expect(review).not.toHaveProperty('id_cliente');
      expect((await chamar('GET', '/api/v1/users/me/reviews/summary', ids.cliente)).json()).toEqual({ count: 1, averageRating: 4 });
      expect((await chamar('GET', '/api/v1/users/me/reviews/summary', outroAvaliador)).json()).toEqual({ count: 0, averageRating: null });
      const [row] = await database.query<{ count: number }>('select count(*) as count from avaliacoes where id_pedido = $1', [id]);
      expect(row!.count).toBe(1);
    });

    it('publica o contrato autenticado no Swagger', async () => {
      const spec = (await app.inject('/openapi/v1.json')).json();
      expect(spec.paths['/api/v1/orders/{id}/review'].post.security).toEqual([{ Bearer: [] }]);
      expect(spec.paths['/api/v1/orders/{id}/review'].post.responses['201']).toBeDefined();
    });
  });

  describe('conta de Cliente com perfil de Fornecedor', () => {
    const sharedId = randomUUID();
    const owner = randomUUID();
    const email = 'conta-compartilhada@example.invalid';
    const professional = { name: 'Nome que não deve substituir o nome do cliente', tipoPessoa: 'PF',
      nomeExibicao: 'Serviços Compartilhados', telefone: '85999997777', cidadeAtuacao: 'Fortaleza', ufAtuacao: 'CE',
      raioAtendimentoKm: 20, especialidades: ['eletrica'] };
    let ownOrder: string;
    let otherOrder: string;
    const setSession = (id: string = sharedId) => {
      supabase.session = { accessToken: 'shared-access', tokenType: 'bearer', refreshToken: 'shared-refresh',
        expiresAtUtc: new Date(Date.now() + 300000), user: { id, email } };
    };
    const login = (url = '/api/v1/auth/login-provider') => app.inject({ method: 'POST', url, payload: { email, password: 'SenhaTeste123' } });
    const refresh = () => app.inject({ method: 'POST', url: '/api/v1/auth/refresh-provider', payload: { refreshToken: 'shared-refresh' } });
    const cpfValido = (base: string) => {
      let cpf = base;
      for (let size = 9; size <= 10; size++) {
        const sum = [...cpf].reduce((total, digit, index) => total + Number(digit) * (size + 1 - index), 0);
        const rest = sum % 11;
        cpf += rest < 2 ? '0' : String(11 - rest);
      }
      return cpf;
    };
    beforeAll(async () => {
      await database.query(`insert into users(id,name,email,role,cpf) values
        ($1,'Cliente Original',$2,'Cliente',$3),($4,'Outro Contratante','outro-compartilhado@example.invalid','Cliente',$5)`,
      [sharedId, email, cpfValido('456781234'), owner, cpfValido('456781235')]);
    });

    it('autentica Cliente para ativação sem conceder acesso profissional antes de concluir', async () => {
      setSession();
      const response = await login();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ providerProfileStatus: 'pending', user: { id: sharedId, role: 'Cliente', name: 'Cliente Original' } });
      expect((await refresh()).json()).toMatchObject({ providerProfileStatus: 'pending', user: { role: 'Cliente' } });
      for (const url of ['/api/v1/fornecedores/me', '/api/v1/provider/summary', '/api/v1/provider/profile', '/api/v1/provider/proposals']) {
        expect((await chamar('GET', url, sharedId)).statusCode).toBe(403);
      }
      expect((await login('/api/v1/auth/login')).json()).toMatchObject({ user: { role: 'Cliente' } });
      expect((await login('/api/v1/auth/login')).json()).not.toHaveProperty('providerProfileStatus');
      const fakeRole = await new SignJWT({ email, role: 'Prestador', user_metadata: { role: 'Prestador', hasProviderProfile: true } })
        .setProtectedHeader({ alg: 'HS256' }).setIssuer(issuer).setAudience('authenticated').setSubject(sharedId)
        .setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode(segredo));
      expect((await app.inject({ method: 'GET', url: '/api/v1/provider/summary', headers: { authorization: `Bearer ${fakeRole}` } })).statusCode).toBe(403);
    });

    it('ativa uma única vez, vincula ao UUID autenticado e preserva identidade, papel e CPF', async () => {
      const [before] = await database.query<{ total: number }>('select count(*) as total from users');
      const url = '/api/v1/fornecedores/me/complete-registration';
      for (const extra of [{ idUsuario: owner }, { role: 'Prestador' }, { email: 'outro@example.invalid' }, { password: 'NovaSenha123' }]) {
        expect((await chamar('POST', url, sharedId, { ...professional, ...extra })).statusCode).toBe(400);
      }
      const responses = await Promise.all([chamar('POST', url, sharedId, professional), chamar('POST', url, sharedId, professional)]);
      expect(responses.map(r => r.statusCode).sort()).toEqual([201,409]);
      expect(responses.find(r => r.statusCode === 201)!.json()).toMatchObject({ idUsuario: sharedId, email, name: 'Cliente Original' });
      expect(await database.query('select id_usuario from fornecedores where id_usuario=$1', [sharedId])).toHaveLength(1);
      expect(await database.query('select id from users where id=$1 and role=$2 and cpf=$3', [sharedId, 'Cliente', cpfValido('456781234')])).toHaveLength(1);
      expect((await database.query('select count(*) as total from users'))[0]).toEqual(before);
      expect(await database.query('select id_usuario from fornecedores where id_usuario=$1', [owner])).toHaveLength(0);
      setSession();
      expect((await login()).json()).toMatchObject({ providerProfileStatus: 'active', user: { role: 'Cliente', id: sharedId } });
      expect((await refresh()).json()).toMatchObject({ providerProfileStatus: 'active', user: { role: 'Cliente' } });
      expect((await login('/api/v1/auth/login')).json()).toMatchObject({ user: { role: 'Cliente' } });
    });

    it('mantém operações de cliente e permite oportunidades, perfil e propostas após ativação', async () => {
      const order = { titulo: 'Pedido da conta compartilhada', categoria: 'Elétrica', descricao: 'Instalar uma tomada no quarto.', localizacao: 'Aldeota, Fortaleza — CE' };
      const own = await chamar('POST', '/api/v1/orders', sharedId, order);
      const other = await chamar('POST', '/api/v1/orders', owner, { ...order, titulo: 'Pedido de outro cliente compartilhado' });
      expect(own.statusCode).toBe(201);
      expect(other.statusCode).toBe(201);
      ownOrder = own.json().id;
      otherOrder = other.json().id;
      expect((await chamar('GET', `/api/v1/orders/${ownOrder}`, sharedId)).statusCode).toBe(200);
      expect((await chamar('GET', `/api/v1/orders/${otherOrder}`, sharedId)).statusCode).toBe(404);
      expect((await chamar('GET', '/api/v1/provider/profile', sharedId)).json()).toMatchObject({ registrationComplete: true, onboardingComplete: true });
      expect((await chamar('PUT', '/api/v1/provider/profile', sharedId, { categoryIds: ['eletrica'], cities: ['Fortaleza'] })).statusCode).toBe(200);
      expect((await chamar('GET', `/api/v1/fornecedores/me/oportunidades/${otherOrder}`, sharedId)).statusCode).toBe(200);
      expect((await chamar('GET', `/api/v1/fornecedores/me/oportunidades/${ownOrder}`, sharedId)).statusCode).toBe(404);
      expect((await chamar('GET', `/api/v1/provider/orders/${ownOrder}`, sharedId)).statusCode).toBe(404);
      const proposal = { value: 180, deadlineDays: 1, description: 'Instalação completa com testes de funcionamento.', warranty: '90 dias de garantia' };
      expect((await chamar('POST', `/api/v1/provider/orders/${ownOrder}/proposals`, sharedId, proposal)).statusCode).toBe(404);
      const sent = await chamar('POST', `/api/v1/provider/orders/${otherOrder}/proposals`, sharedId, proposal);
      expect(sent.statusCode, sent.body).toBe(201);
      expect((await chamar('GET', sent.headers.location as string, sharedId)).statusCode).toBe(200);
      expect((await chamar('GET', sent.headers.location as string, owner)).statusCode).toBe(403);
      const profile = (await chamar('GET', '/api/v1/fornecedores/me', sharedId)).json();
      expect((await chamar('PATCH', '/api/v1/fornecedores/me', sharedId, {
        name: profile.name, nomeExibicao: 'Nome profissional atualizado', telefone: profile.telefone,
        cidadeAtuacao: profile.cidadeAtuacao, ufAtuacao: profile.ufAtuacao, raioAtendimentoKm: 20, especialidades: ['eletrica']
      })).statusCode).toBe(200);
    });

    it('preserva telefone profissional ao mudar contato de Cliente e mantém um único principal', async () => {
      const url = '/api/v1/users/me/profile';
      expect((await chamar('PATCH', url, sharedId, { contato: { tipo: 'email_alt', valor: 'contato-compartilhado@example.invalid' } })).statusCode).toBe(200);
      expect((await chamar('GET', '/api/v1/fornecedores/me', sharedId)).json().telefone).toBe('85999997777');
      expect((await chamar('GET', url, sharedId)).json().contato).toMatchObject({ tipo: 'email_alt', valor: 'contato-compartilhado@example.invalid' });
      expect(await database.query('select id from contatos where id_usuario=$1 and principal', [sharedId])).toHaveLength(1);
      expect((await chamar('PATCH', url, sharedId, { contato: { tipo: 'telefone', valor: 'telefone inválido' } })).statusCode).toBe(400);
      expect((await chamar('PATCH', url, sharedId, { contato: { tipo: 'telefone', valor: '(85) 98888-7777' } })).statusCode).toBe(200);
      expect((await chamar('GET', '/api/v1/fornecedores/me', sharedId)).json().telefone).toBe('85988887777');
      expect(await database.query('select id from contatos where id_usuario=$1 and principal', [sharedId])).toHaveLength(1);
    });

    it('aceita envio multipart da conta compartilhada e impede proposta no próprio pedido', async () => {
      const fresh = await chamar('POST', '/api/v1/orders', owner, { titulo: 'Outro serviço elétrico', categoria: 'Elétrica', descricao: 'Trocar um interruptor.', localizacao: 'Fortaleza, CE' });
      const send = async (id: string) => {
        const boundary = `shared-${randomUUID()}`;
        const data = { requestId: randomUUID(), valueCents: 18000, deadline: '1 dia', startDate: '2099-01-01',
          description: 'Instalação e testes completos do equipamento.', guaranteePeriod: '90 dias', guaranteeType: 'Reexecução gratuita', guaranteeConditions: 'Defeitos do serviço.' };
        return app.inject({ method: 'POST', url: `/api/v1/fornecedores/me/oportunidades/${id}/propostas`,
          headers: { authorization: `Bearer ${await token(sharedId)}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
          payload: `--${boundary}\r\nContent-Disposition: form-data; name="proposal"\r\n\r\n${JSON.stringify(data)}\r\n--${boundary}--\r\n` });
      };
      expect((await send(fresh.json().id)).statusCode).toBe(201);
      expect((await send(ownOrder)).statusCode).toBe(404);
      expect(await database.query('select id from propostas where id_pedido=$1 and id_prestador=$2', [ownOrder, sharedId])).toHaveLength(0);
    });

    it('permite concluir endereço no Cliente após a ativação preencher o CPF', async () => {
      const id = randomUUID();
      await database.query("insert into users(id,name,email,role) values($1,'Cliente sem documento','sem-documento-compartilhado@example.invalid','Cliente')", [id]);
      const cpf = cpfValido('456781236');
      expect((await chamar('POST', '/api/v1/fornecedores/me/complete-registration', id, { ...professional, cpf })).statusCode).toBe(201);
      const payload = { name: 'Cliente sem documento', cpf,
        endereco: { logradouro: 'Rua Teste', numero: '10', bairro: 'Centro', cidade: 'Fortaleza', estado: 'CE', cep: '60000000' },
        contato: { tipo: 'whatsapp', valor: '85999997777' } };
      const completed = await chamar('POST', '/api/v1/users/me/complete-registration', id, payload);
      expect(completed.statusCode, completed.body).toBe(200);
      expect(completed.json()).toMatchObject({ id, role: 'Cliente', cpf });
      expect((await chamar('POST', '/api/v1/users/me/complete-registration', id, payload)).statusCode).toBe(409);
    });

    it('permite PJ mantendo o CPF pessoal da conta e recusa CPF profissional já ativado', async () => {
      const id = randomUUID();
      const cpf = cpfValido('456781237');
      await database.query("insert into users(id,name,email,role,cpf) values($1,'Titular da empresa','empresa-compartilhada@example.invalid','Cliente',$2)", [id, cpf]);
      expect((await chamar('POST', '/api/v1/fornecedores/me/complete-registration', id, { ...professional, tipoPessoa: 'PJ', cnpj: '04.252.011/0001-10' })).statusCode).toBe(201);
      expect((await chamar('GET', '/api/v1/fornecedores/me', id)).json()).toMatchObject({ cpf, tipoPessoa: 'PJ', cnpj: '04252011000110' });
      const another = randomUUID();
      setSession();
      supabase.novoUsuario = { id: another, email: 'duplicidade-profissional@example.invalid' };
      expect((await app.inject({ method: 'POST', url: '/api/v1/auth/register-provider', remoteAddress: '203.0.113.231',
        payload: { ...professional, email: 'duplicidade-profissional@example.invalid', password: 'SenhaTeste123', cpf: cpfValido('456781234') } })).statusCode).toBe(409);
      expect(await database.query('select id from users where id=$1', [another])).toHaveLength(0);
      supabase.novoUsuario = undefined;
    });

    it('não ativa administradores e revoga sessões inativas ou sem perfil profissional', async () => {
      expect((await chamar('POST', '/api/v1/fornecedores/me/complete-registration', ids.admin, professional)).statusCode).toBe(403);
      setSession(ids.admin);
      expect((await login()).statusCode).toBe(403);
      await database.query('delete from fornecedor_especialidades where id_usuario=$1', [sharedId]);
      await database.query('delete from fornecedores where id_usuario=$1', [sharedId]);
      expect((await chamar('GET', '/api/v1/provider/summary', sharedId)).statusCode).toBe(403);
      setSession();
      expect((await refresh()).json()).toMatchObject({ providerProfileStatus: 'pending' });
      await database.query('update users set is_active=false where id=$1', [sharedId]);
      expect((await refresh()).statusCode).toBe(401);
      expect((await login()).statusCode).toBe(401);
    });
  });
});
