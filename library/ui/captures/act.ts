// A step's action, done as a user does it: the target found by its role and accessible name in the accessibility tree,
// scrolled into view, checked to be the one thing there that takes the input, then pressed, tapped or typed into
// through the browser's input pipeline, so hover, press, focus and pointer handlers behave as for a person.
import type { CaptureAction, CaptureName } from './flow'
import { describeTarget, nameMatches } from './flow'

type Session = { send: (method: string, params?: Record<string, unknown>) => Promise<unknown> }
type AXNode = {
  ignored: boolean
  role?: { value: string }
  name?: { value: string }
  properties?: { name: string; value: { value: unknown } }[]
  backendDOMNodeId?: number
}
type Point = { x: number; y: number }

const POLL = 100

/** Why the target is not ready for input yet, or where to give it. */
type Found = { point: Point; objectId: string } | { not: string }

async function find(
  session: Session,
  role: string,
  name: CaptureName,
  within: string | undefined
): Promise<Found> {
  const { root } = (await session.send('DOM.getDocument', { depth: 0 })) as {
    root: { nodeId: number }
  }
  let scope = root.nodeId
  if (within) {
    const { nodeIds } = (await session.send('DOM.querySelectorAll', {
      nodeId: root.nodeId,
      selector: within
    })) as { nodeIds: number[] }
    const shown: number[] = []
    for (const nodeId of nodeIds)
      if (
        await session.send('DOM.getBoxModel', { nodeId }).then(
          () => true,
          () => false
        )
      )
        shown.push(nodeId)
    if (!shown.length) return { not: `has no ${within} shown` }
    scope = shown.at(-1)!
  }
  const { nodes } = (await session.send('Accessibility.queryAXTree', { nodeId: scope, role })) as {
    nodes: AXNode[]
  }
  const matches = nodes.filter(
    (node) => !node.ignored && node.backendDOMNodeId && nameMatches(node.name?.value ?? '', name)
  )
  if (!matches.length) return { not: 'is missing' }
  if (matches.length > 1) return { not: `matches ${matches.length} elements` }
  const [node] = matches as [AXNode]
  if (
    node.properties?.some(
      (property) => property.name === 'disabled' && property.value.value === true
    )
  )
    return { not: 'is disabled' }
  const backendNodeId = node.backendDOMNodeId!
  await session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
  const box = (await session.send('DOM.getBoxModel', { backendNodeId }).catch(() => null)) as {
    model: { border: number[] }
  } | null
  if (!box) return { not: 'is not shown' }
  const quad = box.model.border
  const point = { x: (quad[0]! + quad[4]!) / 2, y: (quad[1]! + quad[5]!) / 2 }
  const {
    object: { objectId }
  } = (await session.send('DOM.resolveNode', { backendNodeId })) as { object: { objectId: string } }
  // What the input would land on at that point: the target, or something drawn over it.
  const { result } = (await session.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: `function (x, y) {
      const hit = document.elementFromPoint(x, y)
      if (hit && (hit === this || this.contains(hit))) return null
      return hit ? hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') + (hit.getAttribute('data-testid') ? '[data-testid=' + hit.getAttribute('data-testid') + ']' : '') : 'nothing'
    }`,
    arguments: [{ value: point.x }, { value: point.y }],
    returnByValue: true
  })) as { result: { value: string | null } }
  if (result.value) return { not: `is covered by ${result.value}` }
  return { point, objectId }
}

/** Finds the target, retrying while the page settles, until `timeout` ms pass; then names what is wrong with it. */
async function target(
  session: Session,
  role: string,
  name: CaptureName,
  within: string | undefined,
  timeout: number
): Promise<{ point: Point; objectId: string }> {
  const end = Date.now() + timeout
  for (;;) {
    const found = await find(session, role, name, within)
    if ('point' in found) return found
    if (Date.now() >= end)
      throw new Error(`${describeTarget(role, name)}${within ? ` in ${within}` : ''} ${found.not}`)
    await new Promise((resolve) => setTimeout(resolve, POLL))
  }
}

async function press(session: Session, point: Point, touch: boolean) {
  if (touch) {
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    return
  }
  await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
  for (const type of ['mousePressed', 'mouseReleased'])
    await session.send('Input.dispatchMouseEvent', {
      type,
      ...point,
      button: 'left',
      clickCount: 1
    })
}

const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' }
} as const

/**
 * Does `action` once. The target is looked up again until `timeout` ms pass, but the input is sent once: a purchase is
 * never pressed twice. `touch` taps instead of clicking, as on a phone.
 */
export async function act(
  session: Session,
  action: CaptureAction,
  { touch, timeout }: { touch: boolean; timeout: number }
): Promise<void> {
  if ('press' in action) {
    const key = KEYS[action.press]
    await session.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key })
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key, text: undefined })
    return
  }
  if ('click' in action) {
    const { role, name, within } = action.click
    const { point } = await target(session, role, name, within, timeout)
    await press(session, point, touch)
    return
  }
  const { role, name, within, text } = action.type
  const { point, objectId } = await target(session, role, name, within, timeout)
  await press(session, point, touch)
  const { result } = (await session.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration:
      'function () { return this === document.activeElement || this.contains(document.activeElement) }',
    returnByValue: true
  })) as { result: { value: boolean } }
  if (!result.value)
    throw new Error(`${describeTarget(role, name)} did not take the focus to type in`)
  await session.send('Input.insertText', { text })
}
