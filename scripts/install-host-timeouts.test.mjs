import {it,expect} from 'vitest';
import {hostTimeouts} from './install-host-command.mjs';

it.each(['inspect','activate','switch-code','stop','stage'])('bounds %s from destination to transport to outer installer',action=>{
  const {grace,destination,transport,checkout,archive,engineMs}=hostTimeouts(action);
  expect(transport).toBeGreaterThan(destination+grace+8); // SSH connect timeout
  const preparation=action==='stage'?checkout+archive+2*grace:0;
  expect(engineMs/1000).toBeGreaterThan(preparation+transport+grace);
});
