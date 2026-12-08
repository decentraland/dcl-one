import type { OptimizeWorkerMessage } from '/shared/types/optimizer';

// Turns the worker's stdout into messages. One JSON object per line is the contract, but a pipe delivers arbitrary chunks:
// a line can split across chunks, several can share one, and library output shows up as non-JSON lines.
export type WorkerOutputHandlers = {
  onMessage: (message: OptimizeWorkerMessage) => void;
  onLog?: (line: string) => void;
};

export type WorkerOutputReader = {
  push: (chunk: Buffer | string) => void;
  flush: () => void;
};

export function createWorkerOutputReader(handlers: WorkerOutputHandlers): WorkerOutputReader {
  let pending = '';

  const handleLine = (line: string) => {
    if (!line.startsWith('{')) {
      if (line.trim()) handlers.onLog?.(line);
      return;
    }
    let message: OptimizeWorkerMessage;
    try {
      message = JSON.parse(line);
    } catch {
      handlers.onLog?.(line);
      return;
    }
    handlers.onMessage(message);
  };

  return {
    push: chunk => {
      pending += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      lines.forEach(handleLine);
    },
    flush: () => {
      if (!pending) return;
      const line = pending;
      pending = '';
      handleLine(line);
    },
  };
}
