// Pure decision functions for automatic lead distribution (rodizio).
// Deno-compatible: no external imports. Also imported by Vitest tests.
// No database/network access here - callers fetch data and pass it in.
// See docs/spec-distribuicao-automatica-leads.md (secao 7.1) for the
// business rules these functions encode (R5, C1).

export interface DistributionTriggerInput {
  isNewConversation: boolean;
  conversationDepartmentId: string | null;
  distributionEnabled: boolean;
  distributionDepartmentId: string | null;
}

export type DistributionTriggerDecision =
  | { shouldTrigger: true }
  | {
      shouldTrigger: false;
      reason:
        | 'not_new_conversation'
        | 'distribution_disabled'
        | 'no_distribution_department'
        | 'department_mismatch';
    };

/**
 * Decide se uma conversa nova deve disparar o rodizio de distribuicao.
 *
 * Regra (risco R5 da spec): o rodizio distribui a partir do departamento
 * CONFIGURADO na distribuicao, nao do departamento da conversa. Por isso so
 * dispara quando o departamento da conversa nova for exatamente o
 * departamento configurado - senao a EF distribuiria agentes de um
 * departamento errado para essa conversa.
 */
export function shouldTriggerDistribution(
  input: DistributionTriggerInput,
): DistributionTriggerDecision {
  if (!input.isNewConversation) {
    return { shouldTrigger: false, reason: 'not_new_conversation' };
  }

  if (!input.distributionEnabled) {
    return { shouldTrigger: false, reason: 'distribution_disabled' };
  }

  if (!input.distributionDepartmentId) {
    return { shouldTrigger: false, reason: 'no_distribution_department' };
  }

  if (input.conversationDepartmentId !== input.distributionDepartmentId) {
    return { shouldTrigger: false, reason: 'department_mismatch' };
  }

  return { shouldTrigger: true };
}

export interface LeadAssignmentInput {
  contactOwnerId: string | null;
  ownerIsActive: boolean;
  forceDepartmentId?: string | null;
}

export type LeadAssignmentDecision =
  | { type: 'inherit_owner'; userId: string }
  | {
      type: 'round_robin';
      reason: 'no_owner' | 'owner_inactive' | 'forced_department';
    };

/**
 * Decide se um lead deve ser atribuido ao dono existente do contato ou
 * seguir para o rodizio (round robin).
 *
 * Regra (C1 da spec - heranca de dono): uma transferencia explicita de
 * departamento (`forceDepartmentId` preenchido) sempre redistribui - o
 * usuario pediu para mover o contato para outro departamento, entao o
 * rodizio deve rodar mesmo que o contato ja tenha dono. Fora esse caso, se
 * o contato tem dono ativo, o lead vai para o dono sem passar pelo rodizio;
 * caso contrario (sem dono ou dono inativo) vai para o rodizio.
 */
export function resolveLeadAssignment(
  input: LeadAssignmentInput,
): LeadAssignmentDecision {
  if (input.forceDepartmentId) {
    return { type: 'round_robin', reason: 'forced_department' };
  }

  if (input.contactOwnerId && input.ownerIsActive) {
    return { type: 'inherit_owner', userId: input.contactOwnerId };
  }

  if (!input.contactOwnerId) {
    return { type: 'round_robin', reason: 'no_owner' };
  }

  return { type: 'round_robin', reason: 'owner_inactive' };
}
