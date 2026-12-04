import { BaseRealm } from '../../lib/realm'
import { HyperClient, HyperApiContext } from '../../lib/hyper/client'

// A hyper API client whose session counts as a client session (not internal), like one
// connected through a transport: it emits session events in distributed mode and can be
// disconnected by the server. realm.buildApi() sessions are internal and do neither.
export function joinClient (realm: BaseRealm, gateProtocol: string = 'test.client'): HyperClient {
  const router = realm.getRouter()
  const session = router.createSession()
  session.setGateProtocol(gateProtocol)
  realm.joinSession(session)
  const api = new HyperClient(realm, new HyperApiContext(router, session, realm))
  api.setSession(session)
  return api
}
