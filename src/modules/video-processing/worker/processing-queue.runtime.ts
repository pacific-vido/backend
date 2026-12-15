export abstract class ProcessingQueueRuntime {
  abstract start(): void;
  abstract shutdown(): Promise<void>;
}
