plugins { `java-library` }
val sdkVersion: String by project
java { toolchain { languageVersion.set(JavaLanguageVersion.of(17)) } }
dependencies {
    compileOnly("com.inductiveautomation.ignitionsdk:ignition-common:$sdkVersion")
    compileOnly("com.inductiveautomation.ignitionsdk:gateway-api:$sdkVersion")
}
// The endpoint logic is the same Python the WebDev project runs: bundled as resources.
val copyPy by tasks.registering(Copy::class) {
    from("../../webdev") { include("tags.py", "read.py", "hist.py", "alarms.py", "_auth.py") }
    into(layout.buildDirectory.dir("generated-resources/py/ai/ugx/mosaic/connector/py"))
}
sourceSets["main"].resources.srcDir(layout.buildDirectory.dir("generated-resources/py"))
tasks.named("processResources") { dependsOn(copyPy) }
