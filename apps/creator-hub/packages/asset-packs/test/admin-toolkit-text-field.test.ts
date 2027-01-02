import { describe, expect, it } from 'vitest';
import { Engine, TextAlignMode, YGUnit, components, type Entity } from '@dcl/ecs';
import ReactEcs, { createReactBasedUiSystem } from '@dcl/react-ecs';
import { TextField } from '../src/admin-toolkit-ui/Primitives';
import { COLORS } from '../src/admin-toolkit-ui/theme';

// The Unity explorer drew no typed text or placeholder in an Input only one line high, so the
// Input itself is the whole bordered 40 px box with its text centred on the left.
async function render(props: Partial<Parameters<typeof TextField>[0]> = {}) {
  const engine = Engine();
  const UiInput = components.UiInput(engine);
  const UiTransform = components.UiTransform(engine);
  const UiBackground = components.UiBackground(engine);
  // The field registers no pointer events; every pointer call is a no-op.
  const pointer = new Proxy({}, { get: () => () => undefined });
  const ui = createReactBasedUiSystem(engine, pointer as never);
  ui.setUiRenderer(() =>
    ReactEcs.createElement(TextField, {
      value: '',
      placeholder: 'Paste your video URL',
      onChange: () => undefined,
      ...props,
    }),
  );
  await engine.update(1);
  const inputs = Array.from(engine.getEntitiesWith(UiInput));
  expect(inputs).toHaveLength(1);
  const [[entity, input]] = inputs;
  return {
    input,
    transform: UiTransform.get(entity),
    background: UiBackground.get(entity),
    parentBackground: UiBackground.getOrNull(UiTransform.get(entity).parent as Entity),
  };
}

describe('TextField', () => {
  it('draws the Input as the whole 40 px box, text centred on the left', async () => {
    const { input, transform, background, parentBackground } = await render();
    expect(transform.height).toBe(40);
    expect(transform.heightUnit).toBe(YGUnit.YGU_POINT);
    expect(input.textAlign).toBe(TextAlignMode.TAM_MIDDLE_LEFT);
    expect(input.placeholder).toBe('Paste your video URL');
    expect(transform.borderTopWidth).toBe(1);
    expect(transform.borderBottomColor).toEqual(COLORS.inputBorder);
    expect(background.color).toEqual(COLORS.inputBackground);
    // No bordered frame around it draws the box instead.
    expect(parentBackground).toBeNull();
  });

  it('draws the danger border when invalid', async () => {
    const { transform } = await render({ invalid: true });
    expect(transform.borderTopColor).toEqual(COLORS.danger);
  });

  it('applies the caller uiTransform to the Input', async () => {
    const { transform } = await render({ uiTransform: { width: '100%' } });
    expect(transform.width).toBe(100);
    expect(transform.widthUnit).toBe(YGUnit.YGU_PERCENT);
    expect(transform.height).toBe(40);
  });
});
