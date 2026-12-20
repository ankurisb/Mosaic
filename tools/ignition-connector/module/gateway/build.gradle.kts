plugins { `java-library` }
val sdkVersion: String by project
// Current 8.1 (8.1.57) and 8.3 both run on Java 17 (the 8.1.57 SDK artifacts require 17).
tasks.withType<JavaCompile>().configureEach { options.release.set(17) }
// 8.1 and 8.3 differ (javax vs jakarta servlets, route access control, script manager): one hook per line.
sourceSets["main"].java.srcDir(if (sdkVersion.startsWith("8.1")) "src/v81/java" else "src/v83/java")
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
