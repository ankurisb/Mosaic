plugins { `java-library` }
val sdkVersion: String by project
// Ignition 8.1 runs Java 11, 8.3 Java 17: compile with JDK 17 for the matching release.
tasks.withType<JavaCompile>().configureEach { options.release.set(if (sdkVersion.startsWith("8.1")) 11 else 17) }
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
