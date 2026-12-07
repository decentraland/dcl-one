import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { afterEach, describe, expect, it, vi } from 'vitest';

import FileInput from './FileInput';

function dropFile(target: HTMLElement, file: File) {
  const dataTransfer = { types: ['Files'], files: [file], items: [] };
  fireEvent.dragEnter(target, { dataTransfer });
  fireEvent.drop(target, { dataTransfer });
}

afterEach(cleanup);

describe('FileInput', () => {
  it('should accept a native file only on its children by default', () => {
    const onDrop = vi.fn();
    const file = new File(['texture'], 'texture.png');
    render(
      <DndProvider backend={HTML5Backend}>
        <FileInput onDrop={onDrop}>
          <span>Asset field</span>
        </FileInput>
        <span>Canvas</span>
      </DndProvider>,
    );

    dropFile(screen.getByText('Canvas'), file);
    expect(onDrop).not.toHaveBeenCalled();
    dropFile(screen.getByText('Asset field'), file);
    expect(onDrop).toHaveBeenCalledExactlyOnceWith([file]);
  });

  it('should route a native file to the nested field before the document target', () => {
    const onDocumentDrop = vi.fn();
    const onFieldDrop = vi.fn();
    const file = new File(['texture'], 'texture.png');
    render(
      <DndProvider backend={HTML5Backend}>
        <FileInput
          dropTarget="document"
          onDrop={onDocumentDrop}
        />
        <FileInput onDrop={onFieldDrop}>
          <span>Asset field</span>
        </FileInput>
        <span>Canvas</span>
      </DndProvider>,
    );

    dropFile(screen.getByText('Asset field'), file);
    expect(onFieldDrop).toHaveBeenCalledExactlyOnceWith([file]);
    expect(onDocumentDrop).not.toHaveBeenCalled();
    dropFile(screen.getByText('Canvas'), file);
    expect(onDocumentDrop).toHaveBeenCalledExactlyOnceWith([file]);
  });
});
