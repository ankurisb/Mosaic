plugins { `java-library` }
val sdkVersion: String by project
// Ignition 8.1.0–8.1.32 run Java 11, 8.1.33+ and 8.3 run Java 17. The 8.1 module is built against an
// older 8.1 SDK with Java 11 bytecode, so ONE file runs on every 8.1 from the tested floor upward.
val java11 = sdkVersion.startsWith("8.1.") && sdkVersion.removePrefix("8.1.").toInt() < 33
tasks.withType<JavaCompile>().configureEach { options.release.set(if (java11) 11 else 17) }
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
