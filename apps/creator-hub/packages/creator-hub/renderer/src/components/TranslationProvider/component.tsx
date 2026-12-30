import { Fragment, useLayoutEffect, type ReactNode } from 'react';
import { IntlProvider } from 'react-intl';
import { useSelector } from '#store';
import { selectors } from '../../modules/store/translation';

export function TranslationProvider(props: { children?: ReactNode }) {
  const locale = useSelector(selectors.getLocale);
  const keys = useSelector(selectors.getKeys);

  // For screen readers, the glyphs of Chinese text and the `:lang()` rules of the stylesheets.
  useLayoutEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  return (
    <IntlProvider
      locale={locale}
      messages={keys}
    >
      {props.children}
    </IntlProvider>
  );
}

/**
 * Mounts its children again when the language changes. `t()` is a plain function, so a memoized
 * component that is only rendered again would keep its text in the previous language.
 */
export function RemountOnLocaleChange(props: { children?: ReactNode }) {
  const locale = useSelector(selectors.getLocale);
  return <Fragment key={locale}>{props.children}</Fragment>;
}
