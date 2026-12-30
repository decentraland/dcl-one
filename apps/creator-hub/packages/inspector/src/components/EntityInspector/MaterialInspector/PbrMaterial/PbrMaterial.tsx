import { t } from '../../../../lib/i18n';
import { selectAssetCatalog } from '../../../../redux/app';
import { useAppSelector } from '../../../../redux/hooks';
import { Block } from '../../../Block';
import { Container } from '../../../Container';
import { CheckboxField, Dropdown, InfoTooltip, RangeField } from '../../../ui';
import { ColorField } from '../../../ui/ColorField';
import { Texture } from '../Texture';
import { TextureType } from '../types';
import { TRANSPARENCY_MODES, usesAlphaTest } from '../utils';
import type { PbrMaterialProps } from './types';

function PbrMaterial({
  castShadows,
  metallic,
  roughness,
  albedoColor,
  albedoColorAlpha,
  reflectivityColor,
  specularIntensity,
  directIntensity,
  transparencyMode,
  alphaTest,
  emissiveIntensity,
  emissiveColor,
  getTextureProps,
}: PbrMaterialProps) {
  const files = useAppSelector(selectAssetCatalog);

  return (
    <>
      <Block>
        <CheckboxField
          label={t('Cast shadows')}
          checked={!!castShadows.value}
          {...castShadows}
        />
      </Block>
      <Block>
        <RangeField
          label={t('Metallic')}
          max={1}
          step={0.1}
          {...metallic}
        />
      </Block>
      <Block>
        <RangeField
          label={t('Roughness')}
          max={1}
          step={0.1}
          {...roughness}
        />
      </Block>
      <Block>
        <ColorField
          label={t('Color')}
          clearable
          {...albedoColor}
        />
      </Block>
      {albedoColorAlpha && (
        <Block>
          <RangeField
            label={
              <>
                {t('Color Alpha')}{' '}
                <InfoTooltip
                  text={t(
                    'Opacity of the Color: 1 is fully opaque, 0 is fully transparent. Has no effect when Transparency Mode is Opaque.',
                  )}
                  type="help"
                />
              </>
            }
            max={1}
            step={0.01}
            {...albedoColorAlpha}
          />
        </Block>
      )}
      <Block>
        <ColorField
          label={t('Reflectivity color')}
          clearable
          {...reflectivityColor}
        />
      </Block>
      <Texture
        label={t('Texture')}
        texture={TextureType.TT_TEXTURE}
        files={files}
        getInputProps={getTextureProps}
      />
      <Container
        label={t('Intensity')}
        border
        initialOpen={false}
      >
        <RangeField
          label={t('Specular')}
          max={1}
          step={0.1}
          {...specularIntensity}
        />
        <RangeField
          label={t('Direct')}
          max={1}
          step={0.1}
          {...directIntensity}
        />
      </Container>
      <Container
        label={t('Transparency')}
        border
        initialOpen={false}
      >
        <Block>
          <Dropdown
            label={t('Transparency Mode')}
            options={TRANSPARENCY_MODES}
            {...transparencyMode}
          />
        </Block>
        {usesAlphaTest(transparencyMode.value as string | number | undefined) && (
          <Block>
            <RangeField
              label={
                <>
                  {t('Alpha test')}{' '}
                  <InfoTooltip
                    text={t(
                      'Pixels with alpha below this threshold are cut out; the rest are fully opaque.',
                    )}
                    type="help"
                  />
                </>
              }
              max={1}
              step={0.1}
              {...alphaTest}
            />
          </Block>
        )}
      </Container>
      <Container
        label={t('Emissive')}
        border
        initialOpen={false}
      >
        <Block>
          <RangeField
            label={t('Emissive Intensity')}
            max={1}
            step={0.1}
            {...emissiveIntensity}
          />
        </Block>
        <Block>
          <ColorField
            label={t('Emissive color')}
            clearable
            {...emissiveColor}
          />
        </Block>
        <Texture
          label={t('Emissive texture')}
          texture={TextureType.TT_EMISSIVE_TEXTURE}
          files={files}
          getInputProps={getTextureProps}
        />
      </Container>
      <Texture
        label={t('Bump texture')}
        texture={TextureType.TT_BUMP_TEXTURE}
        files={files}
        getInputProps={getTextureProps}
      />
    </>
  );
}

export default PbrMaterial;
