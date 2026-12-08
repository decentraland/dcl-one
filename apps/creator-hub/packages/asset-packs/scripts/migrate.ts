import { globSync, readFileSync, writeFileSync } from 'fs';
import type {
  AssetData,
  LegacyAssetData,
  Component,
  AssetDataWithoutComposite,
} from '../src/types.ts';
import {
  isAssetData,
  isAssetPackData,
  isLegacyAssetData,
  isAssetDataWithoutComposite,
} from '../src/types.ts';

function createComponent(componentName: string, componentData: any): Component {
  return {
    name: componentName,
    data: {
      '0': {
        json: componentData,
      },
    },
  };
}

function convertToNewFormat(oldData: LegacyAssetData): AssetData {
  const newData: AssetData = {
    id: oldData.id,
    name: oldData.name,
    category: oldData.category,
    tags: oldData.tags,
    composite: {
      version: 1,
      components: [],
    },
  };

  for (const [componentName, componentData] of Object.entries(oldData.components)) {
    const component = createComponent(componentName, componentData);
    newData.composite.components.push(component);
  }

  return newData;
}

function migrateFile(filePath: string) {
  console.log(`Processing ${filePath}...`);

  try {
    const content = readFileSync(filePath, 'utf-8');
    const data = JSON.parse(content);

    if (isAssetDataWithoutComposite(data)) {
      console.log(`Skipping ${filePath} - already migrated`);
      return;
    }

    if (isAssetData(data)) {
      console.log(
        'This file has the composite data inside, it needs to be moved into a separate file.',
      );
      const { composite, ...rest } = data;
      const newData = rest as AssetDataWithoutComposite;
      writeFileSync(filePath, JSON.stringify(newData, null, 2));
      const compositePath = `${filePath.replace('data.json', 'composite.json')}`;
      writeFileSync(compositePath, JSON.stringify(composite, null, 2));
      console.log(`Successfully migrated ${filePath}`);
      return;
    }

    if (!isLegacyAssetData(data)) {
      throw new Error(`Error processing ${filePath} - not a legacy asset data`);
    }

    console.log(`Migrating ${filePath}...`);
    const oldData = data as LegacyAssetData;
    const newData = convertToNewFormat(oldData);

    writeFileSync(filePath, JSON.stringify(newData, null, 2));
    console.log(`Successfully migrated ${filePath}`);
  } catch (error) {
    console.error(`Error processing ${filePath}:`, error);
    console.log('Continuing with next file...');
  }
}

async function migrate() {
  const files = globSync('packs/**/data.json');

  console.log(`Found ${files.length} files to process`);

  let migrated = 0;
  let skipped = 0;
  let failed = 0;

  for (const [index, file] of files.entries()) {
    console.log(`\nProcessing file ${index + 1} of ${files.length}`);
    try {
      const content = readFileSync(file, 'utf-8');
      const data = JSON.parse(content);
      if (isAssetPackData(data) && !isAssetData(data) && !isAssetDataWithoutComposite(data)) {
        console.log(`Skipping ${file} - asset pack data`);
        continue;
      }

      if (isAssetDataWithoutComposite(data)) {
        skipped++;
      } else {
        migrateFile(file);
        migrated++;
      }
    } catch (error) {
      console.error(`Error with file ${file}:`, error);
      failed++;
    }
  }

  return {
    files: files.length,
    migrated,
    skipped,
    failed,
  };
}

migrate()
  .then(data => {
    console.log('\nMigration complete!');
    console.log(`Total files processed: ${data.files}`);
    console.log(`- Successfully migrated: ${data.migrated}`);
    console.log(`- Already migrated (skipped): ${data.skipped}`);
    console.log(`- Failed: ${data.failed}`);
  })
  .catch(error => {
    console.error('Error during migration:', error);
  });
