import ReactEcs, { Button, ReactEcsRenderer, UiEntity } from '@dcl/sdk/react-ecs'
import { Color4 } from '@dcl/sdk/math'
import { engine, InputModifier } from '@dcl/sdk/ecs'

export function setupUi() {
  ReactEcsRenderer.setUiRenderer(uiComponent)
}

let disableAll = false
let disableWalk = false
let disableJog = false
let disableRun = false
let disableJump = false
let disableEmote = false

function updateInputModifier() {
  InputModifier.createOrReplace(engine.PlayerEntity, {
    mode: {
      $case: 'standard',
      standard: { disableAll, disableWalk, disableJog, disableRun, disableJump, disableEmote }
    }
  })
}

function reset() {
  disableAll = disableWalk = disableJog = disableRun = disableJump = disableEmote = false
}

const buttonsWidth = 150
const buttonsHeight = 75
const buttonFontSize = 18

const uiComponent = () => (
  <UiEntity
    uiTransform={{
      width: 250,
      height: 600,

      flexDirection: 'column',
        alignItems: 'center',
        positionType: 'absolute',
        position: { right: '1%', top: '3%' }
    }}>
    <Button
      value="Disable All"
      fontSize={buttonFontSize}
      variant="primary"
      uiTransform={{ width: buttonsWidth, height: buttonsHeight }}
      onMouseDown={() => {
        console.log('Clicked on Disable All')
        disableAll = !disableAll;
        updateInputModifier()
      }}
      uiBackground={{
      color : disableAll ? Color4.Green() : Color4.Red()
      }}
    />
    <Button
      value="Disable Run"
      fontSize={buttonFontSize}
      variant="primary"
      uiTransform={{ width: buttonsWidth, height: buttonsHeight }}
      onMouseDown={() => {
        console.log('Clicked on Disable Run')
        disableRun = !disableRun
        updateInputModifier()
      }}
      uiBackground={{
        color : disableRun ? Color4.Green() : Color4.Red()
        }}
    />
    <Button
      value="Disable Jog"
      fontSize={buttonFontSize}
      variant="primary"
      uiTransform={{ width: buttonsWidth, height: buttonsHeight }}
      onMouseDown={() => {
        console.log('Clicked on Disable Jog')
        disableJog = !disableJog
        updateInputModifier()
      }}
      uiBackground={{
        color : disableJog ? Color4.Green() : Color4.Red()
        }}
    />
    <Button
      value="Disable Walk"
      fontSize={buttonFontSize}
      variant="primary"
      uiTransform={{ width: buttonsWidth, height: buttonsHeight }}
      onMouseDown={() => {
        console.log('Clicked on Disable Walk')
        disableWalk = !disableWalk
        updateInputModifier()
      }}
      uiBackground={{
        color : disableWalk ? Color4.Green() : Color4.Red()
        }}
    />
     <Button
      value="Disable Jump"
      fontSize={buttonFontSize}
      variant="primary"
      uiTransform={{ width: buttonsWidth, height: buttonsHeight }}
      onMouseDown={() => {
        console.log('Clicked on Disable Jump')
        disableJump = !disableJump
        updateInputModifier()
      }}
      uiBackground={{
        color : disableJump ? Color4.Green() : Color4.Red()
        }}
    />
     <Button
      value="Disable Emote"
      fontSize={buttonFontSize}
      variant="primary"
      uiTransform={{ width: buttonsWidth, height: buttonsHeight }}
      onMouseDown={() => {
        console.log('Clicked on Disable Emote')
        disableEmote = !disableEmote
        updateInputModifier()
      }}
      uiBackground={{
        color : disableEmote ? Color4.Green() : Color4.Red()
        }}
    />
    <Button
      value="Reset"
      fontSize={buttonFontSize}
      variant="primary"
      uiTransform={{ width: buttonsWidth, height: buttonsHeight }}
      onMouseDown={() => {
        console.log('Clicked on Reset')

        reset()
        updateInputModifier()
      }}
    />
    <Button
      value="REMOVE COMPONENT"
      fontSize={buttonFontSize}
      variant="primary"
      uiTransform={{ width: buttonsWidth, height: buttonsHeight }}
      onMouseDown={() => {
        reset()
        InputModifier.deleteFrom(engine.PlayerEntity)
      }}
    />
  </UiEntity>
)
