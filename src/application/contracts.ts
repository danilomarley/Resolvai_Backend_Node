import type { Contato } from '../domain/contato.js';
import type { Email } from '../domain/email.js';
import type { Endereco } from '../domain/endereco.js';
import type { FiltroEstagio, StatusPedido, UserRole } from '../domain/enums.js';
import type { User } from '../domain/user.js';
import type { Fornecedor } from '../domain/fornecedor.js';
import type { EspecialidadeResponse, FornecedorResponse } from './dtos/fornecedores.js';
import type { PaginaResponse } from './dtos/common.js';
import type { ResumoHomeResponse } from './dtos/home.js';
import type { NovaFotoPedidoRequest, PedidoResponse, PedidoResumoResponse } from './dtos/pedidos.js';
import type { ListarOportunidadesQuery, OportunidadeDetalhe, OportunidadesResponse } from './dtos/oportunidades.js';

/**
 * Portador do Bearer token da requisição atual (equivalente ao ICurrentUser da API C#).
 */
export interface CurrentUser {
  isAuthenticated: boolean;
  id?: string;
  email?: string;
  role?: UserRole;
  /** Derived from the persisted professional profile, never from JWT metadata. */
  hasProviderProfile?: boolean;
}

export const usuarioAnonimo: CurrentUser = { isAuthenticated: false };

export interface IUserRepository {
  getById(id: string): Promise<User | null>;
  getByEmail(email: Email): Promise<User | null>;
  existsByEmail(email: Email): Promise<boolean>;
  existsByCpf(cpf: string, excludingUserId: string, role: UserRole): Promise<boolean>;
  getAll(): Promise<User[]>;
  add(user: User): Promise<void>;
  update(user: User): Promise<void>;
}

export interface IEnderecoRepository {
  add(endereco: Endereco): Promise<void>;
  getPrincipal(idUsuario: string): Promise<Endereco | null>;
  /** Substitui os dados do endereço principal do usuário; cria se ainda não existir. */
  salvarPrincipal(endereco: Endereco): Promise<void>;
}

export interface IContatoRepository {
  add(contato: Contato): Promise<void>;
  getPrincipal(idUsuario: string): Promise<Contato | null>;
  /** Substitui os dados do contato principal do usuário; cria se ainda não existir. */
  salvarPrincipal(contato: Contato): Promise<void>;
}

// Consultas de leitura retornam projeções, sem carregar agregados desnecessários.
export interface IPedidoQueries {
  list(userId: string, status: StatusPedido | undefined, page: number, pageSize: number, stage?: FiltroEstagio): Promise<PaginaResponse<PedidoResumoResponse>>;
  getById(id: string, userId: string): Promise<PedidoResponse | null>;
  getSummary(userId: string): Promise<ResumoHomeResponse>;
}

export interface IPedidoRepository {
  add(id: string, idCliente: string, escopoJson: string, fotos: NovaFotoPedidoRequest[]): Promise<void>;
  /** Troca escopo e fotos de um pedido aberto, sem proposta aceita (#85). */
  update(id: string, idCliente: string, escopoJson: string, fotos: NovaFotoPedidoRequest[]): Promise<ResultadoAlteracaoPedido>;
  /** Cancela um pedido aberto, sem proposta aceita, e libera as propostas pendentes (#85). */
  cancel(id: string, idCliente: string, motivo: string | null): Promise<ResultadoAlteracaoPedido>;
  /** O contratante confirma que o servico foi feito: pedido em andamento (pago) vira concluido (#92). */
  complete(id: string, idCliente: string): Promise<ResultadoAlteracaoPedido>;
}

/**
 * notFound: o pedido não existe ou é de outro cliente. closed: já foi cancelado, concluído ou está em andamento.
 * proposalChosen: o cliente já aceitou uma proposta. Na conclusão, closed é qualquer pedido que não está em andamento.
 */
export type ResultadoAlteracaoPedido = 'ok' | 'notFound' | 'closed' | 'proposalChosen' | 'proposalReceived';

export interface IOportunidadeQueries {
  list(providerId: string, query: ListarOportunidadesQuery): Promise<OportunidadesResponse>;
  getById(id: string, providerId: string): Promise<OportunidadeDetalhe | null>;
}

export interface SupabaseAuthUser {
  id: string;
  email: string;
}

export interface SupabaseSession {
  accessToken: string;
  tokenType: string;
  expiresAtUtc: Date;
  refreshToken: string | null;
  user: SupabaseAuthUser;
}

export interface ISupabaseAuthClient {
  requestPasswordRecovery(email: string, redirectTo?: string): Promise<void>;
  refreshSession(refreshToken: string): Promise<SupabaseSession>;
  signInWithPassword(email: string, password: string): Promise<SupabaseSession>;
  signUp(email: string, password: string, name: string): Promise<SupabaseAuthUser>;
  adminCreateUser(email: string, password: string, name: string): Promise<SupabaseAuthUser>;
  verifyPasswordRecovery(email: string, token: string): Promise<SupabaseSession>;
  updateOwnPassword(accessToken: string, password: string): Promise<void>;
}

export interface IEspecialidadeQueries {
  listActive(): Promise<EspecialidadeResponse[]>;
}

export interface IFornecedorRepository {
  existsByCnpj(cnpj: string): Promise<boolean>;
  getByUsuarioId(id: string): Promise<FornecedorResponse | null>;
  addComplete(user: User, fornecedor: Fornecedor, contato: Contato, especialidades: string[]): Promise<void>;
  completeExisting(user: User, fornecedor: Fornecedor, contato: Contato, especialidades: string[]): Promise<void>;
  updateComplete(user: User, fornecedor: Fornecedor, contato: Contato, especialidades: string[]): Promise<void>;
}

/**
 * Armazenamento das fotos dos pedidos (Supabase Storage). Devolve a URL pública do arquivo.
 */
export interface IArmazenamentoFotos {
  enviar(caminho: string, conteudo: Buffer, contentType: string): Promise<string>;
}

export interface MensagemChat {
  role: 'user' | 'assistant';
  content: string;
}

export interface EscopoSugerido {
  titulo?: string;
  categoria?: string;
  descricao?: string;
  localizacao?: string;
  detalhes?: string;
  urgencia?: string;
  especificacoes?: string;
}

export interface RespostaAssistente {
  resposta: string;
  escopo: EscopoSugerido;
  completo: boolean;
}

/**
 * Assistente de IA que conversa com o cliente para montar o escopo do pedido (#69).
 */
export interface IAssistentePedido {
  responder(mensagens: MensagemChat[], imagem?: import('./dtos/assistente.js').ImagemAssistente): Promise<RespostaAssistente>;
}
