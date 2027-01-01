import { cleanErrorMessage, isDevWarning } from '../../../../agents/bevy/src/scene-errors';

// React's missing-key warning as each runtime writes it: the desktop runtime
// JSON-encodes every string argument, the web runtime writes them as they are.
const desktopKeyWarning =
  'ERROR "Warning: Each child in a list should have a unique \\"key\\" prop.%s%s See https://reactjs.org/link/warning-keys for more information.%s" "" "\\n\\nCheck the render method of `Panel`." "\\n    in UiEntity"';
const webKeyWarning =
  'ERROR Warning: Each child in a list should have a unique "key" prop.%s%s See https://reactjs.org/link/warning-keys for more information.%s  \n\nCheck the render method of `Panel`.';

describe('isDevWarning', () => {
  describe('when the desktop runtime logged a React warning', () => {
    it('should be a development warning despite the opening quote', () => {
      expect(isDevWarning(desktopKeyWarning)).toBe(true);
    });
  });

  describe('when the web runtime logged a React warning', () => {
    it('should be a development warning', () => {
      expect(isDevWarning(webKeyWarning)).toBe(true);
    });
  });

  describe('when the scene threw an error', () => {
    it('should not be a development warning in either form', () => {
      expect(isDevWarning('ERROR "TypeError: Cannot read properties of undefined"')).toBe(false);
      expect(isDevWarning('ERROR TypeError: Cannot read properties of undefined')).toBe(false);
    });

    it('should not be a development warning when the word appears later in the message', () => {
      expect(isDevWarning('ERROR "Error: Warning: light limit reached"')).toBe(false);
    });
  });
});

describe('cleanErrorMessage', () => {
  describe('when the message is a JSON-encoded string', () => {
    it('should unwrap the quotes and drop the prefix', () => {
      expect(cleanErrorMessage('ERROR "TypeError: x is not a function"')).toBe(
        'TypeError: x is not a function',
      );
    });
  });

  describe('when the message carries an escaped stack', () => {
    it('should keep the first line only', () => {
      expect(cleanErrorMessage('ERROR Error: boom\\n    at main (index.js:1:1)')).toBe(
        'Error: boom',
      );
    });
  });

  describe('when the engine serialized an error to an empty object', () => {
    it('should return an empty message', () => {
      expect(cleanErrorMessage('ERROR {}')).toBe('');
    });
  });
});
