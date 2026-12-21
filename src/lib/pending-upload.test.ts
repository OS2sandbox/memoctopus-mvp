import { describe, it, expect, beforeEach } from 'vitest';
import {
  setPendingUploadFiles,
  takePendingUploadFiles,
  clearPendingUploads,
} from './pending-upload';

// ─── clearPendingUploads (sign-out isolation) ──────────────────────────────────

describe('clearPendingUploads', () => {
  beforeEach(() => clearPendingUploads());

  it('drops picked upload files so the next user cannot consume them', () => {
    const file = new File(['secret audio'], 'recording.webm', { type: 'audio/webm' });
    setPendingUploadFiles([file]);

    clearPendingUploads();

    expect(takePendingUploadFiles()).toEqual([]);
  });
});

// ─── picked upload files ───────────────────────────────────────────────────────

describe('setPendingUploadFiles / takePendingUploadFiles', () => {
  beforeEach(() => clearPendingUploads());

  it('hands over every picked file, in the order picked', () => {
    const files = ['a.mp3', 'b.mp3', 'c.mp3'].map((n) => new File(['x'], n));
    setPendingUploadFiles(files);

    expect(takePendingUploadFiles().map((f) => f.name)).toEqual(['a.mp3', 'b.mp3', 'c.mp3']);
  });

  it('hands the files over once', () => {
    setPendingUploadFiles([new File(['x'], 'a.mp3')]);
    takePendingUploadFiles();

    expect(takePendingUploadFiles()).toEqual([]);
  });
});
