import { desktopInvoke } from "./invoke";

interface SystemOneAnswer {
  type: string;
  noul?: number;
}

export interface SystemOneResponse {
  answers: Record<string, SystemOneAnswer>;
}

export function evaluateTypeSafe(state: string, questions: Record<string, unknown>): Promise<SystemOneResponse> {
  return desktopInvoke<SystemOneResponse>("typesafe_eval", { state, questions });
}
