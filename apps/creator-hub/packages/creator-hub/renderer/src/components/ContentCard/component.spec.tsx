import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ContentCard } from '.';

describe('ContentCard', () => {
  afterEach(cleanup);

  describe('when it has a description, which the card cuts at two lines', () => {
    it('should give the whole text in the tooltip of the button that covers the card', () => {
      render(
        <ContentCard
          title="Video Streaming"
          description="A long description"
        />,
      );

      const button = screen.getByRole('button', { name: 'Video Streaming' });
      expect(button.title).toBe('Video Streaming\nA long description');
    });
  });

  describe('when it has no description', () => {
    it('should give the title alone', () => {
      render(<ContentCard title="Video Streaming" />);

      expect(screen.getByRole('button').title).toBe('Video Streaming');
    });
  });
});
