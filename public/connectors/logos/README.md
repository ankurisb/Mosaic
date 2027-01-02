# Connector logos

Vendor logos for the Industrial connectors cards (Settings → Data sources → Industrial connectors). Mosaic serves them
itself (no CDN), so they also work air-gapped.

Two files per connector, named by connector id:

| File | Use |
|---|---|
| `<id>.png` | light theme: the vendor's logo on a transparent background |
| `<id>-dark.png` | dark theme: the same logo with its dark lettering turned light and its brand colours kept |

PNG, transparent background, 96 px high (shown at 28–32 px, sharp on high-density screens), margins trimmed.
Current set: ignition, kepware, litmus, opcua, maximo, pi (AVEVA), fabric, thingsboard, ih (Siemens Xcelerator mark), datamosaix (FactoryTalk), cognite.

A missing `<id>.png` shows the connector's initials; a missing `-dark` file falls back to the light logo.
Follow each vendor's brand rules (clear space, no recolouring beyond a light version for dark backgrounds, no
distortion) and check partner-use terms before a customer-facing release.
