const evaluations = new Map<string, AbortController>();

export function isGoalEvaluating(chatId: string): boolean {
  return evaluations.has(chatId);
}

export function beginGoalEvaluation(chatId: string): AbortSignal {
  const controller = new AbortController();
  evaluations.set(chatId, controller);
  return controller.signal;
}

export function cancelGoalEvaluation(chatId: string): void {
  evaluations.get(chatId)?.abort();
}

export function endGoalEvaluation(chatId: string): void {
  evaluations.delete(chatId);
}
