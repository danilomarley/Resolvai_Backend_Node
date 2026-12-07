import type { CobrancaPix, ConsultaCobranca, IGatewayPagamento, NovaCobrancaPix } from '../../application/services/pagamento-service.js';
import { ServicoIndisponivelException } from '../../application/errors.js';

export interface MercadoPagoOptions {
  accessToken: string;
  baseUrl: string;
  /** Tempo maximo de cada chamada, em milissegundos. */
  timeoutMs?: number;
}

interface PagamentoMp {
  id?: number | string;
  status?: string;
  status_detail?: string;
  date_of_expiration?: string | null;
  point_of_interaction?: { transaction_data?: { qr_code?: string; qr_code_base64?: string } };
  message?: string;
}

const mensagemIndisponivel = 'O pagamento está indisponível no momento. Tente novamente em instantes.';

/** Data no formato que o Mercado Pago pede (ISO com deslocamento), fixada em Brasília (-03:00). */
export function dataParaMercadoPago(data: Date): string {
  return `${new Date(data.getTime() - 3 * 3600_000).toISOString().slice(0, -1)}-03:00`;
}

/**
 * Traduz o status do Mercado Pago para o vocabulario que o servico ja entende (PAID, EXPIRED, CANCELLED, PENDING).
 * approved quita; cancelled com status_detail expired e expiracao; os demais continuam pendentes.
 */
export function statusDoMercadoPago(status: string | undefined, detalhe: string | undefined): string {
  switch (status) {
    case 'approved':
      return 'PAID';
    case 'cancelled':
      return detalhe === 'expired' ? 'EXPIRED' : 'CANCELLED';
    default:
      return 'PENDING';
  }
}

/**
 * Cliente do Mercado Pago para Pix (API de pagamentos, /v1/payments). O Access Token vai como Bearer e cada
 * cobranca usa o id interno como X-Idempotency-Key, entao repetir a chamada nao cobra duas vezes. Nao ha
 * simulacao de pagamento: o Pix e confirmado por consulta de status. Falha de rede ou erro do provedor vira 503,
 * sem repassar o texto do provedor ao usuario.
 */
export class MercadoPagoClient implements IGatewayPagamento {
  readonly ambienteTeste = false;

  constructor(
    private readonly options: MercadoPagoOptions,
    private readonly http: typeof fetch = fetch
  ) {}

  async criarPix(nova: NovaCobrancaPix): Promise<CobrancaPix> {
    if (!nova.emailPagador) {
      throw new ServicoIndisponivelException(mensagemIndisponivel, { cause: new Error('Mercado Pago exige o e-mail do pagador.') });
    }

    const expiraEm = new Date(Date.now() + nova.expiraEmSegundos * 1000);
    const pagamento = await this.chamar('POST', '/v1/payments', nova.idExterno, {
      transaction_amount: nova.valorCentavos / 100,
      description: nova.descricao,
      payment_method_id: 'pix',
      external_reference: nova.idExterno,
      date_of_expiration: dataParaMercadoPago(expiraEm),
      payer: { email: nova.emailPagador },
      metadata: nova.metadata
    });

    const dados = pagamento.point_of_interaction?.transaction_data;
    if (pagamento.id === undefined || !dados?.qr_code) {
      throw new ServicoIndisponivelException(mensagemIndisponivel);
    }

    return {
      id: String(pagamento.id),
      status: statusDoMercadoPago(pagamento.status, pagamento.status_detail),
      brCode: dados.qr_code,
      // A API devolve so a base64; a tela espera uma imagem embutida (data URI).
      qrCodeBase64: dados.qr_code_base64 ? `data:image/png;base64,${dados.qr_code_base64}` : null,
      expiraEm: pagamento.date_of_expiration ? new Date(pagamento.date_of_expiration) : expiraEm
    };
  }

  async consultar(id: string): Promise<ConsultaCobranca> {
    const pagamento = await this.chamar('GET', `/v1/payments/${encodeURIComponent(id)}`);
    return { status: statusDoMercadoPago(pagamento.status, pagamento.status_detail) };
  }

  async simularPagamento(): Promise<void> {
    throw new ServicoIndisponivelException('O Mercado Pago não tem simulação de pagamento.');
  }

  private async chamar(metodo: 'GET' | 'POST', caminho: string, chaveIdempotencia?: string, corpo?: unknown): Promise<PagamentoMp> {
    let resposta: Response;
    try {
      resposta = await this.http(`${this.options.baseUrl}${caminho}`, {
        method: metodo,
        headers: {
          Authorization: `Bearer ${this.options.accessToken}`,
          ...(corpo ? { 'Content-Type': 'application/json' } : {}),
          ...(chaveIdempotencia ? { 'X-Idempotency-Key': chaveIdempotencia } : {})
        },
        body: corpo ? JSON.stringify(corpo) : undefined,
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 15000)
      });
    } catch (erro) {
      throw new ServicoIndisponivelException(mensagemIndisponivel, { cause: erro });
    }

    const json = (await resposta.json().catch(() => null)) as PagamentoMp | null;
    if (!resposta.ok || !json) {
      throw new ServicoIndisponivelException(mensagemIndisponivel, {
        cause: new Error(`Mercado Pago ${resposta.status} ${caminho.split('?')[0]}: ${json?.message ?? 'sem detalhe'}`)
      });
    }

    return json;
  }
}
