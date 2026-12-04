Feature: Store download counters
  The homepages show how many times each app has been downloaded, using the
  stores' own reporting rather than in-app analytics, so the transparency
  claims on the page stay verifiable.

  Scenario: Download counts load from the published store stats
    Given the site is built with sample store stats
    When I visit the home page
    Then the downloads counter is visible with totals for Health Flare and Inner Flare
    And the downloads counter says the counts come from the stores, not the apps
    And the downloads counter says when it was last refreshed

  Scenario: The downloads counter stays hidden without published stats
    Given the site is built without store stats
    When I visit the home page
    Then the downloads counter stays hidden

  Scenario: The Inner Flare page shows its own download count
    Given the site is built with sample store stats
    When I visit the Inner Flare page
    Then the downloads counter is visible with Inner Flare downloads
    And the Inner Flare counter does not show Health Flare numbers
