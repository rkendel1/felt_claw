// Memory Core coordinates published-index readers with atomic shadow publication.
type Waiter = {
  kind: "read" | "write";
  resolve: (release: () => void) => void;
};

type GenerationLeaseState = {
  readers: number;
  writer: boolean;
  queue: Waiter[];
};

const states = new Map<string, GenerationLeaseState>();

function stateFor(key: string): GenerationLeaseState {
  const existing = states.get(key);
  if (existing) {
    return existing;
  }
  const created = { readers: 0, writer: false, queue: [] };
  states.set(key, created);
  return created;
}

function drain(key: string, state: GenerationLeaseState): void {
  if (state.writer || state.readers > 0) {
    return;
  }
  const first = state.queue.shift();
  if (!first) {
    states.delete(key);
    return;
  }
  if (first.kind === "write") {
    state.writer = true;
    first.resolve(() => {
      state.writer = false;
      drain(key, state);
    });
    return;
  }
  const readers = [first];
  while (state.queue[0]?.kind === "read") {
    readers.push(state.queue.shift()!);
  }
  state.readers = readers.length;
  for (const reader of readers) {
    reader.resolve(() => {
      state.readers -= 1;
      drain(key, state);
    });
  }
}

async function acquire(key: string, kind: Waiter["kind"]): Promise<() => void> {
  const state = stateFor(key);
  return await new Promise<() => void>((resolve) => {
    state.queue.push({ kind, resolve });
    drain(key, state);
  });
}

async function withLease<T>(key: string, kind: Waiter["kind"], run: () => Promise<T>): Promise<T> {
  const release = await acquire(key, kind);
  try {
    return await run();
  } finally {
    release();
  }
}

export async function acquireMemoryIndexReadGeneration(databasePath: string): Promise<() => void> {
  return await acquire(databasePath, "read");
}

export async function withMemoryIndexPublishGeneration<T>(
  databasePath: string,
  run: () => Promise<T>,
): Promise<T> {
  return await withLease(databasePath, "write", run);
}
