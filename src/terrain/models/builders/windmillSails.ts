import type * as THREE from 'three';
import { SAILS_SPAN } from '../farmDims';
import { defineModelBuilder, partsGeometry } from '../recipe';
import { sailsParts } from './windmill';

/** B02 · `builder: 'windmillSails'` (`mat: 'rotor'`): four sails 21 m across at scale 1 (`recipe.height` = span). */
export default defineModelBuilder('windmillSails', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(sailsParts((recipe.height || SAILS_SPAN) / SAILS_SPAN), lod, 'windmillSails', rand));
