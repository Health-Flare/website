// Step definitions for brand_images.feature
// "the built site is inspected" is defined in ci-cd.steps.js and fills
// this.distFiles.

import { readFileSync } from 'fs';
import { Then } from '@cucumber/cucumber';
import { expect } from '@playwright/test';

const ORIGIN = 'https://healthflare.org';

const isInnerFlare = (file) => file.startsWith('dist/inner-flare/');

// Width and height sit at fixed offsets in a PNG's header.
function pngSize(file) {
  const png = readFileSync(file);
  return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
}

Then('every public page has a 1200x630 share image for its product', function () {
  const pages = this.distFiles.filter((f) => f.endsWith('.html') && f !== 'dist/404.html');
  expect(pages.length).toBeGreaterThan(0);
  for (const file of pages) {
    const html = readFileSync(file, 'utf8');
    const image = (html.match(/property="og:image" content="([^"]+)"/) || [])[1];
    const name = isInnerFlare(file) ? 'og-inner-flare.png' : 'og-health-flare.png';
    expect(image, file).toBe(`${ORIGIN}/assets/${name}`);
    expect(pngSize(image.replace(ORIGIN, 'dist')), file).toBe('1200x630');
  }
});

Then('every page links the favicon set for its product', function () {
  const pages = this.distFiles.filter((f) => f.endsWith('.html'));
  expect(pages.length).toBeGreaterThan(0);
  for (const file of pages) {
    const html = readFileSync(file, 'utf8');
    const icons = [...html.matchAll(/assets\/favicon\/([^"]+)"/g)].map((m) => m[1]);
    expect(icons.length, file).toBeGreaterThan(0);
    for (const icon of icons) {
      expect(icon.startsWith('innerflare-'), `${file}: ${icon}`).toBe(isInnerFlare(file));
    }
  }
});

Then('every web manifest icon exists at its stated size', function () {
  const manifests = this.distFiles.filter((f) => f.endsWith('.webmanifest'));
  expect(manifests).toHaveLength(2);
  for (const file of manifests) {
    for (const icon of JSON.parse(readFileSync(file, 'utf8')).icons) {
      expect(pngSize(`dist${icon.src}`), `${file}: ${icon.src}`).toBe(icon.sizes);
    }
  }
});
