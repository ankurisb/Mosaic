// Mosaic read-only connector as a signed Ignition module (Standard gateways). Edge does not run
// third-party modules, so Edge uses the WebDev project instead; both serve the SAME Python endpoints.
plugins { id("io.ia.sdk.modl") version "0.5.0" }

val sdkVersion: String by project   // 8.3.11 or 8.1.57 (gradle.properties / -PsdkVersion=)
version = "1.1.1"

ignitionModule {
    name.set("Mosaic Connector")
    fileName.set("Mosaic-Connector-${sdkVersion.substringBeforeLast('.')}")
    id.set("ai.ugx.mosaic.connector")
    moduleVersion.set("${project.version}")
    moduleDescription.set("Read-only tag, history and alarm endpoints for Mosaic (token-checked, GET only).")
    requiredIgnitionVersion.set(if (sdkVersion.startsWith("8.1")) sdkVersion else "8.3.0")   // the SDK it was built against = tested floor
    freeModule.set(true)
    projectScopes.putAll(mapOf(":gateway" to "G"))
    hooks.putAll(mapOf("ai.ugx.mosaic.connector.GatewayHook" to "G"))
    skipModlSigning.set(findProperty("ignition.signing.keystoreFile") == null)
}
