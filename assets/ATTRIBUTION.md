# VigilGrace Asset Licensing & Attribution Record

This document records the licensing, sources, and attribution requirements for visual, branding, and media assets integrated into the VigilGrace application, in accordance with Priority 4 of the product redesign.

## Core App Assets

### App Icon & Splash Branding
- **Asset Name:** App Icon (`assets/images/icon.png`, `android-icon-*.png`, `splash-icon.png`)
- **Description:** VigilGrace official safety shield & bloom emblem with high-contrast burgundy & ivory tones.
- **Source:** Internal project repository / VigilGrace brand design.
- **License:** Proprietary / VigilGrace Project License.
- **Status:** Integrated.

### OpenStreetMap Tile Previews & Geodata
- **Asset / Service:** OpenStreetMap Static Map Tiles & Overpass API
- **Source:** https://www.openstreetmap.org/ & https://overpass-api.de/
- **License:** Open Data Commons Open Database License (ODbL) 1.0; Map tiles © OpenStreetMap contributors under CC-BY-SA 2.0.
- **Attribution:** "© OpenStreetMap contributors"
- **Status:** Integrated for live location previews and safe-location emergency discovery with local Haversine calculations and fallback.

### Vector Iconography
- **Component:** `src/ui/vigil/Icon.tsx`
- **Description:** 24px outline vector icon set (1.75 stroke, rounded joins and caps) designed specifically for the VigilGrace design system.
- **Source:** Authored internally with SVG paths inspired by Lucide / Feather icon geometry.
- **License:** ISC / MIT Compatible.
- **Status:** Integrated natively without runtime icon font dependencies.

### Safe Locations Civic Registry Fallback
- **Component:** `src/services/safe-locations.ts`
- **Description:** Verified public emergency service category coordinates and emergency dispatch structures.
- **Source:** Public sector emergency service standards & civic directory structures.
- **License:** Public Domain / Open Government Data.
- **Status:** Integrated as resilient offline fallback.
