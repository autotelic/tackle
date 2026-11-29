import { homedir } from 'node:os'
import { join } from 'node:path'
import { stateDir } from './state-dir.ts'
import {
  createTelePiHumanChannel,
  loadTelePiConfig,
  type QuestionContext,
  telePiConfigExists,
} from './telepi.ts'
import { createTerminalHumanChannel } from './terminal-human.ts'

/**
 * Pick the human channel (#14): TelePi when its config exists, terminal
 * otherwise. `--channel terminal|telepi` forces a choice.
 */
export type HumanChannel = {
  askHuman: (question: string, signal?: AbortSignal) => Promise<string>
  askWithOptions: (question: string, options: string[], signal?: AbortSignal) => Promise<string>
  close: () => void
}

export async function createHumanChannel(
  kind: 'terminal' | 'telepi' | undefined,
  context?: () => QuestionContext,
  extras?: { liveIds?: Set<string> },
): Promise<HumanChannel> {
  const resolved = kind ?? ((await telePiConfigExists()) ? 'telepi' : 'terminal')
  if (resolved === 'telepi') {
    const config = await loadTelePiConfig()
    const channel = createTelePiHumanChannel({
      config,
      questionsDir: join(stateDir(), 'questions'),
      answersDir: join(stateDir(), 'answers'),
      ...(context ? { context } : {}),
      ...(extras?.liveIds ? { liveIds: extras.liveIds } : {}),
    })
    return { ...channel, close: () => {} }
  }
  const terminal = createTerminalHumanChannel()
  return {
    askHuman: terminal.askHuman,
    askWithOptions: (question, options) =>
      terminal.askHuman(`${question} (${options.join(' / ')})`),
    close: terminal.close,
  }
}
