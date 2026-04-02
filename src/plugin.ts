import streamDeck from "@elgato/streamdeck";

import { NetworkMonitor } from "./actions/network-monitor";

streamDeck.actions.registerAction(new NetworkMonitor());

streamDeck.connect();
