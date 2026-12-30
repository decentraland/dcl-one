import type { CompositeDefinition, IEngine } from '@dcl/ecs';

import { dumpEngineToComposite } from './utils/engine-to-composite';
import type { Operation, StateProvider, Transaction } from './state-manager';
import { OperationType } from './state-manager';

/**
 * Stands in for the composite of the scene where a document is edited that is only written when
 * the creator saves it. It keeps the values that an undo goes back to.
 */
export class DocumentProvider implements StateProvider {
  readonly name = 'composite';

  private composite: CompositeDefinition;
  private readonly engine: IEngine;
  private readonly onChange: () => void;

  constructor(engine: IEngine, onChange: () => void) {
    this.engine = engine;
    this.onChange = onChange;
    this.composite = dumpEngineToComposite(engine, 'json');
  }

  canHandle(operation: Operation): boolean {
    return operation.type === OperationType.COMPOSITE_UPDATE;
  }

  async processOperation(): Promise<void> {}

  async onTransactionComplete(transaction: Transaction): Promise<void> {
    if (transaction.operations.some(operation => this.canHandle(operation))) this.refresh();
  }

  async saveComposite(): Promise<CompositeDefinition> {
    this.refresh();
    return this.composite;
  }

  getComposite(): CompositeDefinition {
    return this.composite;
  }

  private refresh() {
    this.composite = dumpEngineToComposite(this.engine, 'json');
    this.onChange();
  }
}
