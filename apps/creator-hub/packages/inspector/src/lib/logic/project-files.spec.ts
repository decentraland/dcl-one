import {
  createUnpublishedTest,
  getAssetsRelativePath,
  getPublishIgnorePatterns,
  getPublishRulesWith,
  HIDDEN_PROJECT_PATTERNS,
} from './project-files';

describe('lib/logic/project-files', () => {
  describe('when the scene has a .dclignore', () => {
    const isUnpublished = createUnpublishedTest(
      getPublishIgnorePatterns('# drafts\nprototypes\n\n*.psd\n'),
    );

    it('should leave out the files and folders it lists', () => {
      expect(isUnpublished('prototypes/rock.glb')).toBe(true);
      expect(isUnpublished('prototypes/')).toBe(true);
      expect(isUnpublished('assets/textures/cover.psd')).toBe(true);
    });

    it('should publish the rest of the scene', () => {
      expect(isUnpublished('assets/models/rock.glb')).toBe(false);
      expect(isUnpublished('assets/')).toBe(false);
      expect(isUnpublished('promote/index.html')).toBe(false);
      expect(isUnpublished('scene.json')).toBe(false);
    });

    it('should leave out what sdk-commands always leaves out', () => {
      expect(isUnpublished('design/gdd.md')).toBe(true);
      expect(isUnpublished('.gitignore')).toBe(true);
      expect(isUnpublished('package.json')).toBe(true);
    });
  });

  describe('when the scene has no .dclignore', () => {
    const isUnpublished = createUnpublishedTest(getPublishIgnorePatterns(null));

    it('should use the default list', () => {
      expect(isUnpublished('thumbnails/')).toBe(true);
      expect(isUnpublished('assets/models/rock.blend')).toBe(true);
      expect(isUnpublished('assets/models/rock.glb')).toBe(false);
    });
  });

  describe('when the path is a script', () => {
    const isUnpublished = createUnpublishedTest(getPublishIgnorePatterns(null));

    it('should count it as published, since the build carries it', () => {
      expect(isUnpublished('src/index.ts')).toBe(false);
      expect(isUnpublished('assets/scripts/door.tsx')).toBe(false);
    });
  });

  describe('when the path is outside the scene', () => {
    const isUnpublished = createUnpublishedTest(['*']);

    it('should not judge it', () => {
      expect(isUnpublished('')).toBe(false);
      expect(isUnpublished('../other/rock.glb')).toBe(false);
      expect(isUnpublished('/abs/rock.glb')).toBe(false);
    });
  });

  describe('HIDDEN_PROJECT_PATTERNS', () => {
    const isHidden = createUnpublishedTest(HIDDEN_PROJECT_PATTERNS);

    it('should hide dependencies, the build output and dot files', () => {
      expect(isHidden('node_modules/')).toBe(true);
      expect(isHidden('bin/')).toBe(true);
      expect(isHidden('.env')).toBe(true);
      expect(isHidden('.claude/')).toBe(true);
    });

    it('should hide the context and instructions of AI assistants and the engine state', () => {
      for (const path of [
        'agent/',
        'dclcontext/',
        'AGENTS.md',
        'CLAUDE.md',
        'GEMINI.md',
        'cursor.config',
        'cursorignore',
        'skills-lock.json',
        'main.crdt',
      ]) {
        expect(isHidden(path)).toBe(true);
      }
    });

    it('should keep the ignore files and a nested bin folder', () => {
      expect(isHidden('.dclignore')).toBe(false);
      expect(isHidden('.gitignore')).toBe(false);
      expect(isHidden('assets/bin/')).toBe(false);
      expect(isHidden('src/agent/')).toBe(false);
      expect(isHidden('design/gdd.md')).toBe(false);
    });
  });

  describe('getAssetsRelativePath', () => {
    it('should name a path from the assets folder', () => {
      expect(getAssetsRelativePath('assets/models/rock.glb')).toBe('models/rock.glb');
      expect(getAssetsRelativePath('prototypes/rock.glb')).toBe('../prototypes/rock.glb');
    });
  });

  describe('getPublishRulesWith', () => {
    const isUnpublished = (content: string | null, path: string) =>
      createUnpublishedTest(getPublishIgnorePatterns(content))(path);

    describe('when a published file is left out', () => {
      const content = getPublishRulesWith('prototypes\n', 'assets/models/rock.glb', false)!;

      it('should add a rule for that file alone', () => {
        expect(content).toBe('prototypes\n/assets/models/rock.glb\n');
        expect(isUnpublished(content, 'assets/models/rock.glb')).toBe(true);
        expect(isUnpublished(content, 'assets/models/tree.glb')).toBe(false);
      });
    });

    describe('when a folder is left out', () => {
      it('should leave out what is inside it', () => {
        const content = getPublishRulesWith('', 'prototypes/', false)!;
        expect(content).toBe('/prototypes/\n');
        expect(isUnpublished(content, 'prototypes/rock.glb')).toBe(true);
      });
    });

    describe('when a file the scene left out is brought back', () => {
      it('should drop its rule', () => {
        const content = getPublishRulesWith(
          '# drafts\n/prototypes/rock.glb\n*.psd\n',
          'prototypes/rock.glb',
          true,
        );
        expect(content).toBe('# drafts\n*.psd\n');
      });

      it('should add a rule that brings it back when a pattern covers it', () => {
        const content = getPublishRulesWith('*.psd\n', 'assets/cover.psd', true)!;
        expect(content).toBe('*.psd\n!/assets/cover.psd\n');
        expect(isUnpublished(content, 'assets/cover.psd')).toBe(false);
        expect(isUnpublished(content, 'assets/other.psd')).toBe(true);
      });

      it('should undo its own rule when it is left out again', () => {
        const content = getPublishRulesWith(
          '*.psd\n!/assets/cover.psd\n',
          'assets/cover.psd',
          false,
        );
        expect(content).toBe('*.psd\n');
      });
    });

    describe('when the scene has no .dclignore', () => {
      it('should start from the default list, so a default entry can be brought back', () => {
        const content = getPublishRulesWith(null, 'thumbnails/', true)!;
        expect(content.startsWith('.*\npackage.json\n')).toBe(true);
        expect(content.endsWith('!/thumbnails/\n')).toBe(true);
        expect(isUnpublished(content, 'thumbnails/rock.png')).toBe(false);
      });
    });

    describe('when no rule can bring a file back', () => {
      it('should refuse a file sdk-commands always leaves out', () => {
        expect(getPublishRulesWith('', 'design/gdd.md', true)).toBeNull();
        expect(getPublishRulesWith('', '.env', true)).toBeNull();
      });

      it('should refuse a file inside a folder that is left out', () => {
        expect(getPublishRulesWith('prototypes\n', 'prototypes/rock.glb', true)).toBeNull();
      });

      it('should refuse a change that is already done', () => {
        expect(getPublishRulesWith('', 'assets/rock.glb', true)).toBeNull();
      });
    });

    describe('when the path holds wildcard characters', () => {
      it('should leave out that path alone', () => {
        const content = getPublishRulesWith('', 'assets/rock[1].glb', false)!;
        expect(isUnpublished(content, 'assets/rock[1].glb')).toBe(true);
        expect(isUnpublished(content, 'assets/rock1.glb')).toBe(false);
      });
    });
  });
});
