// The accounts package's public entry: what a package that requires it (`requires: { accounts: '^1.3' }`) may know
// of it. Types only. A connector whose only setup UI is its ConnectorUI.setup requires accounts, the one package that
// shows it (on the connector's account page in Settings → Networks): without it, nothing would. A change here changes
// what other packages build on: bump accounts' version (ext/contracts.test.ts says which bump).

/** Settings → Networks, the accounts package's page of every account. Since 1.3. */
export type NetworksSettingsPath = '/settings/ext/accounts/networks';

/**
 * The page of one account in Settings → Networks (its account id escaped by the package's slug), where a connector's
 * setup (ConnectorUI.setup) shows. Since 1.3.
 */
export type AccountPagePath = `${NetworksSettingsPath}/${string}`;
