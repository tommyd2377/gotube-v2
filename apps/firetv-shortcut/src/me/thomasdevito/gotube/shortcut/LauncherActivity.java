package me.thomasdevito.gotube.shortcut;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.widget.Toast;

public class LauncherActivity extends Activity {
  private static final String GOTUBE_PACKAGE = "me.thomasdevito.gotube.firetv27";

  @Override
  public void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    PackageManager packages = getPackageManager();
    Intent launch = packages.getLeanbackLaunchIntentForPackage(GOTUBE_PACKAGE);
    if (launch == null) {
      launch = packages.getLaunchIntentForPackage(GOTUBE_PACKAGE);
    }
    if (launch != null) {
      startActivity(launch);
    } else {
      Toast.makeText(this, "GoTube is not installed", Toast.LENGTH_LONG).show();
    }
    finish();
  }
}
