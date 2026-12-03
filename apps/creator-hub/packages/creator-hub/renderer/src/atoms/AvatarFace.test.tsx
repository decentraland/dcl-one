import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import AvatarFace from './AvatarFace';

const profile = (face256?: string) => ({ name: 'Ada', avatar: { snapshots: { face256 } } });

describe('AvatarFace', () => {
  beforeEach(() => {
    // Happy DOM completes images without a decoded intrinsic size. Provide the browser's loading state.
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(false);
  });

  afterEach(() => vi.restoreAllMocks());

  test('the face is an image named after the profile', () => {
    render(<AvatarFace avatar={profile('https://content.example/face.png')} />);

    expect(screen.getByRole('img', { name: 'Ada' }).getAttribute('src')).toBe(
      'https://content.example/face.png',
    );
  });

  test('a snapshot that is a content hash loads from the content URL', () => {
    render(
      <AvatarFace
        avatar={profile('bafyface')}
        contentUrl="https://content.example/contents/"
      />,
    );

    expect(screen.getByRole('img', { name: 'Ada' }).getAttribute('src')).toBe(
      'https://content.example/contents/bafyface',
    );
  });

  test('a profile with no face shows the guest glyph with the name', () => {
    render(<AvatarFace avatar={{ name: 'Ada' }} />);

    const face = screen.getByRole('img', { name: 'Ada' });
    expect(face.tagName).toBe('SPAN');
    expect(face.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  test('an image that fails to load falls back to the guest glyph', () => {
    render(<AvatarFace avatar={profile('https://content.example/missing.png')} />);

    fireEvent.error(screen.getByRole('img', { name: 'Ada' }));

    const face = screen.getByRole('img', { name: 'Ada' });
    expect(face.tagName).toBe('SPAN');
    expect(document.querySelector('img')).toBeNull();
  });

  test('an empty alt makes the face decorative', () => {
    const { container, rerender } = render(
      <AvatarFace
        avatar={profile('https://content.example/face.png')}
        alt=""
      />,
    );

    expect(screen.queryByRole('img')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('alt')).toBe('');

    rerender(
      <AvatarFace
        avatar={null}
        alt=""
      />,
    );
    expect(screen.queryByRole('img')).toBeNull();
  });

  test('size, inline and a class of the caller are set on the root', () => {
    const { container } = render(
      <AvatarFace
        avatar={null}
        size="tiny"
        inline
        className="mine"
      />,
    );

    const root = container.firstElementChild;
    expect(root?.getAttribute('data-size')).toBe('tiny');
    expect(root?.hasAttribute('data-inline')).toBe(true);
    expect(root?.classList.contains('mine')).toBe(true);
  });
});
