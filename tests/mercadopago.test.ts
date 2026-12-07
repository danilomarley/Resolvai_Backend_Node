import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ServicoIndisponivelException } from '../src/application/errors.js';
import { PagamentoService } from '../src/application/services/pagamento-service.js';
import { escolherGatewayPagamento } from '../src/composicao.js';
import { loadConfig } from '../src/config/env.js';
import { AbacatePayClient } from '../src/infrastructure/pagamento/abacatepay-client.js';
import { dataParaMercadoPago, MercadoPagoClient, statusDoMercadoPago } from '../src/infrastructure/pagamento/mercadopago-client.js';
import { FakeGatewayPagamento, FakePagamentoRepository, usuario } from './fakes.js';

const resposta = (corpo: unknown, status = 200) => new Response(JSON.stringify(corpo), { status, headers: { 'Content-Type': 'application/json' } });
const nova = { valorCentavos: 45000, descricao: 'ResolvAI pedido X', idExterno: 'id-1', expiraEmSegundos: 1800, emailPagador: 'cliente@example.com', metadata: { pedidoId: 'p' } };

describe('MercadoPagoClient', () => {
  it('cria o Pix em /v1/payments com Bearer, idempotência e valor em reais, e devolve o copia e cola e o QR como data URI', async () => {
    const chamadas: { url: string; init: RequestInit }[] = [];
    const http = (async (url: string, init: RequestInit) => {
      chamadas.push({ url, init });
      return resposta(
        { id: 5466310457, status: 'pending', status_detail: 'pending_waiting_transfer', point_of_interaction: { transaction_data: { qr_code: '00020126pix', qr_code_base64: 'iVBORw0KGgo' } } },
        201
      );
    }) as unknown as typeof fetch;
    const client = new MercadoPagoClient({ accessToken: 'TOKEN', baseUrl: 'https://api.exemplo' }, http);

    const cobranca = await client.criarPix(nova);
    expect(cobranca).toMatchObject({ id: '5466310457', status: 'PENDING', brCode: '00020126pix', qrCodeBase64: 'data:image/png;base64,iVBORw0KGgo' });
    expect(cobranca.expiraEm!.getTime()).toBeGreaterThan(Date.now());
    expect(client.ambienteTeste).toBe(false);

    expect(chamadas[0]!.url).toBe('https://api.exemplo/v1/payments');
    const cabecalhos = chamadas[0]!.init.headers as Record<string, string>;
    expect(cabecalhos.Authorization).toBe('Bearer TOKEN');
    expect(cabecalhos['X-Idempotency-Key']).toBe('id-1');
    const corpo = JSON.parse(chamadas[0]!.init.body as string);
    expect(corpo).toMatchObject({
      transaction_amount: 450,
      payment_method_id: 'pix',
      external_reference: 'id-1',
      description: 'ResolvAI pedido X',
      payer: { email: 'cliente@example.com' }
    });
    expect(corpo.date_of_expiration).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}-03:00$/);
  });

  it('consulta o pagamento por id e traduz o status', async () => {
    const urls: string[] = [];
    let atual: unknown = { id: 1, status: 'pending' };
    const http = (async (url: string) => {
      urls.push(url);
      return resposta(atual);
    }) as unknown as typeof fetch;
    const client = new MercadoPagoClient({ accessToken: 'T', baseUrl: 'https://api.exemplo' }, http);

    expect(await client.consultar('1')).toEqual({ status: 'PENDING' });
    atual = { id: 1, status: 'approved', status_detail: 'accredited' };
    expect(await client.consultar('1')).toEqual({ status: 'PAID' });
    expect(urls[0]).toBe('https://api.exemplo/v1/payments/1');
  });

  it('traduz os status do Mercado Pago', () => {
    expect(statusDoMercadoPago('approved', 'accredited')).toBe('PAID');
    expect(statusDoMercadoPago('cancelled', 'expired')).toBe('EXPIRED');
    expect(statusDoMercadoPago('cancelled', 'by_collector')).toBe('CANCELLED');
    expect(statusDoMercadoPago('in_process', 'offline_process')).toBe('PENDING');
    expect(statusDoMercadoPago('rejected', 'cc_rejected_other_reason')).toBe('PENDING');
    expect(statusDoMercadoPago(undefined, undefined)).toBe('PENDING');
  });

  it('escreve a expiração em Brasília (-03:00)', () => {
    expect(dataParaMercadoPago(new Date('2026-12-07T15:00:00.000Z'))).toBe('2026-12-07T12:00:00.000-03:00');
  });

  it('erro do provedor, resposta incompleta, rede e falta de e-mail viram 503 sem repassar o texto do provedor', async () => {
    const com = (http: typeof fetch) => new MercadoPagoClient({ accessToken: 'T', baseUrl: 'https://api.exemplo' }, http);
    const erro = com((async () => resposta({ message: 'invalid access token', status: 401 }, 401)) as unknown as typeof fetch);
    await expect(erro.criarPix(nova)).rejects.toThrow(ServicoIndisponivelException);
    await expect(erro.criarPix(nova)).rejects.not.toThrow('invalid access token');

    const incompleta = com((async () => resposta({ id: 1, status: 'pending' }, 201)) as unknown as typeof fetch);
    await expect(incompleta.criarPix(nova)).rejects.toThrow(ServicoIndisponivelException);

    const fora = com((async () => {
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch);
    await expect(fora.consultar('1')).rejects.toThrow(ServicoIndisponivelException);

    let chamou = false;
    const semEmail = com((async () => {
      chamou = true;
      return resposta({});
    }) as unknown as typeof fetch);
    await expect(semEmail.criarPix({ ...nova, emailPagador: undefined })).rejects.toThrow(ServicoIndisponivelException);
    expect(chamou).toBe(false);
  });

  it('não existe simulação de pagamento', async () => {
    const client = new MercadoPagoClient({ accessToken: 'T', baseUrl: 'https://api.exemplo' });
    await expect(client.simularPagamento()).rejects.toThrow(ServicoIndisponivelException);
  });
});

describe('Mercado Pago no serviço e na configuração', () => {
  it('o e-mail do contratante chega ao gateway ao gerar o Pix', async () => {
    const repo = new FakePagamentoRepository();
    const gateway = new FakeGatewayPagamento();
    const cliente = randomUUID();
    const pedido = randomUUID();
    repo.contrato = { orderId: pedido, contractId: randomUUID(), contractStatus: 'assinado', value: 800, customerEmail: 'cliente@example.com' };
    await new PagamentoService(repo, gateway, undefined).iniciar(usuario(cliente), pedido);
    expect(gateway.criadas[0]!.emailPagador).toBe('cliente@example.com');
  });

  const ambiente = {
    DATABASE_URL: 'postgresql://synthetic.invalid/test',
    SUPABASE_URL: 'https://auth.example.invalid',
    SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_ROLE_KEY: 'service',
    SUPABASE_JWT_SECRET: 'segredo'
  };

  it('o token do Mercado Pago tem prioridade sobre a AbacatePay', () => {
    const ambos = loadConfig({ ...ambiente, MERCADOPAGO_ACCESS_TOKEN: 'TOKEN', ABACATEPAY_API_KEY: 'abc_dev_x' });
    expect(ambos.mercadopago).toEqual({ accessToken: 'TOKEN', baseUrl: 'https://api.mercadopago.com' });
    expect(escolherGatewayPagamento(ambos)).toBeInstanceOf(MercadoPagoClient);
    expect(escolherGatewayPagamento(loadConfig({ ...ambiente, ABACATEPAY_API_KEY: 'abc_dev_x' }))).toBeInstanceOf(AbacatePayClient);
    expect(escolherGatewayPagamento(loadConfig(ambiente))).toBeUndefined();
  });
});
