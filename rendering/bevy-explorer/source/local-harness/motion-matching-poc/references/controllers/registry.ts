import type { GroundControllerPort } from './contract.ts'
import { emmPort } from './emm.ts'
import { kinemaPort } from './kinema.ts'
import { pontonPort } from './ponton.ts'

export const controllerPorts: readonly GroundControllerPort[] = [pontonPort, emmPort, kinemaPort]
