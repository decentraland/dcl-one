import { describe, expect, it } from 'vitest';

import { changedKeys, toTexts, translationProblem } from '/shared/translation-catalog';
import { LOCALES } from '/shared/types/translation';

import * as languages from './locales';
import translatedEnglish from './locales/translated-english.json';

/*
 * `TranslationPath` comes from `en.json` alone, so nothing type-checks the other languages against
 * it. react-intl does not fall back to English either: for a missing key it renders the id, and the
 * user reads "analytics.detail.window.title" as UI text. These tests are the only thing that
 * catches it.
 */
const FIX = 'Run `pnpm run translate` in packages/creator-hub (see docs/translations.md)';

const EN = toTexts(languages.en);

/* Characters that Simplified Chinese writes in another way. */
const TRADITIONAL =
  /[個們來這時會對學國開關閉發現點選擇設為與資訊檔載儲權審構頁屬標籤語應無錯誤請輸從還經將產頭貼圖場動態長實際擁幫創專數據連網鏈結視覽編輯變啟項構單後邊幣錢號獲過運錄區塊級類稱組織處總體費賣買賺贊確認證讀寫聽說話給]/;

describe('translation locales', () => {
  describe.each(LOCALES.filter(locale => locale !== 'en'))('%s', locale => {
    const texts = toTexts(languages[locale]);

    it('should have translations of the current English texts', () => {
      expect(changedKeys(EN, translatedEnglish, locale), FIX).toEqual([]);
    });

    /*
     * A renamed placeholder is silently dropped at format time, so its value never reaches the
     * user. Machine translation renames them readily: "Data as of {date}" can come back as
     * "Datos a fecha de {fecha}".
     */
    it('should translate every English text and keep its placeholders', () => {
      const problems = Object.entries(EN)
        .map(([key, english]) => [key, translationProblem(english, texts[key])])
        .filter(([, problem]) => problem);

      expect(problems, FIX).toEqual([]);
    });

    it('should not carry keys English no longer defines', () => {
      expect(
        Object.keys(texts).filter(key => !(key in EN)),
        FIX,
      ).toEqual([]);
    });
  });

  it('should write Chinese in Simplified characters', () => {
    const traditional = Object.entries(toTexts(languages.zh)).filter(([, text]) =>
      TRADITIONAL.test(text),
    );

    expect(traditional).toEqual([]);
  });
});
