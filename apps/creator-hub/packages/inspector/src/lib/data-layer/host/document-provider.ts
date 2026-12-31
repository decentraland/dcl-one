import type { Operation, StateProvider, Transaction } from './state-manager';
import { OperationType } from './state-manager';

/**
 * Stands in for the composite of the scene where a document is edited that is only written when
 * the creator saves it.
 */
export class DocumentProvider implements StateProvider {
  readonly name = 'composite';

  private readonly onChange: () => void;

  constructor(onChange: () => void) {
    this.onChange = onChange;
  }

  canHandle(operation: Operation): boolean {
    return operation.type === OperationType.COMPOSITE_UPDATE;
  }

  async processOperation(): Promise<void> {}

  async onTransactionComplete(transaction: Transaction): Promise<void> {
    if (transaction.operations.some(operation => this.canHandle(operation))) this.onChange();
  }

  async saveComposite(): Promise<void> {
    this.onChange();
  }
}
