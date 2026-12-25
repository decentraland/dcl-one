// url=<DCL_FIGMA_FILE>?node-id=15916-718
// source=components/Modal/Modal.tsx
// component=Modal
// contract=1
import figma from 'figma'
// The caller supplies the illustration artwork; all variants share the same dimensions. The library holds none of the
// illustrations, so `illustration` stays unmapped and the resolver reports which one the design asks for.
export default {
  example: figma.tsx`<Modal title={title} image={<img src={illustration} alt="" width={60} height={60} />} onClose={onClose} />`,
  imports: ["import { Modal } from '@dcl/one-ui'"],
  id: 'ModalIllustration',
  metadata: { nestable: true }
}
