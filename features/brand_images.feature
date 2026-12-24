Feature: Share cards and favicons
  As someone sharing or bookmarking a Health Flare page
  I want the preview and icon to show the right product
  So that an Inner Flare link never looks like a Health Flare one

  # Images are copied from Health-Flare/brand (see docs/brand/README.md).

  Scenario: Every public page has a full-size share card for its own product
    When the built site is inspected
    Then every public page has a 1200x630 share image for its product

  Scenario: Every page uses its own product's favicon
    When the built site is inspected
    Then every page links the favicon set for its product

  Scenario: The web manifests point at real icons
    When the built site is inspected
    Then every web manifest icon exists at its stated size
