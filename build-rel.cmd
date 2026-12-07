@echo off
rem JAVA_HOME must point to a JDK 17+ (Android Studio ships one in its "jbr" directory).
rem Intentionally not hardcoded here: no machine-specific paths belong in the repo.
if not defined JAVA_HOME (
  echo [ERROR] JAVA_HOME is not set. Point it to a JDK 17+ before building.
  exit /b 1
)
set "PATH=%JAVA_HOME%\bin;%PATH%"
echo JAVA_HOME: %JAVA_HOME%
java -version 2>&1
echo ---
gradlew assembleRelease --console=plain
echo EXIT_CODE=%ERRORLEVEL%
