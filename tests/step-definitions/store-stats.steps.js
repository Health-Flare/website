// Step definitions for store_stats.feature
// Covers the downloads counter on both homepages: it renders from
// /downloads.json when that file is published, and stays hidden otherwise.

import { Given, When, Then } from '@cucumber/cucumber';
import { expect } from '@playwright/test';
import { mkdir, rm, writeFile } from 'fs/promises';
import { resolve } from 'path';

const downloadsJsonPath = () => resolve(process.cwd(), 'dist', 'downloads.json');

const SAMPLE_STATS = {
  generatedAt: '2026-11-30T10:30:00Z',
  apps: {
    healthflare: { name: 'Health Flare', ios: 1000, android: 500 },
    'inner-flare': { name: 'Inner Flare', ios: 40, android: 12 },
  },
};

Given('the site is built with sample store stats', async function () {
  await mkdir(resolve(process.cwd(), 'dist'), { recursive: true });
  await writeFile(downloadsJsonPath(), JSON.stringify(SAMPLE_STATS));
});

Given('the site is built without store stats', async function () {
  await rm(downloadsJsonPath(), { force: true });
});

When('I visit the home page', async function () {
  if (!this.page) await this.launchBrowser();
  await this.page.goto(this.config.baseURL, { waitUntil: 'networkidle' });
});

When('I visit the Inner Flare page', async function () {
  if (!this.page) await this.launchBrowser();
  await this.page.goto(`${this.config.baseURL}/inner-flare/`, {
    waitUntil: 'networkidle',
  });
});

Then('the downloads counter is visible with totals for Health Flare and Inner Flare', async function () {
  const strip = this.page.locator('#downloads');
  await expect(strip).toBeVisible();
  await expect(this.page.locator('#hf-total')).toHaveText('1,500');
  await expect(this.page.locator('#inner-flare-total')).toHaveText('52');
});

Then('the downloads counter is visible with Inner Flare downloads', async function () {
  const strip = this.page.locator('#downloads');
  await expect(strip).toBeVisible();
  await expect(this.page.locator('#inner-flare-total')).toHaveText('52');
});

Then('the Inner Flare counter does not show Health Flare numbers', async function () {
  await expect(this.page.locator('#hf-count')).toHaveCount(0);
});

Then('the downloads counter says the counts come from the stores, not the apps', async function () {
  const note = this.page.locator('.downloads-note');
  await expect(note).toBeVisible();
  const text = await note.textContent();
  expect(text).toMatch(/App Store and Google Play/i);
  expect(text).toMatch(/not by the app/i);
});

Then('the downloads counter says when it was last refreshed', async function () {
  await expect(this.page.locator('#downloads-date')).toHaveText(/November 30, 2026/);
});

Then('the downloads counter stays hidden', async function () {
  // networkidle lets the fetch settle before asserting on the hidden state.
  const strip = this.page.locator('#downloads');
  await expect(strip).toBeHidden();
});
