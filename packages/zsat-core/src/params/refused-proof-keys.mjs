// Proof keys that mainnet must never use: whoever made one can forge proofs with it. Each digest is that of a
// verification key file, of its canonical JSON or of a zkey. Both lists only grow: a key that is replaced stays here,
// because its secrets do not go away.

/** Every development key this repository has ever pinned, also the replaced ones. */
export const REFUSED_DEVELOPMENT_KEY_DIGESTS = Object.freeze([
  "de394b7123c289c5104a8ee9ff4b38746d926ba83abec8b706f1b1a8c7537582",
  "bc9dc8380f5987d910743ac76693a540823ffa0c692330cf27377e23fc56192a",
  "06ae4746bdb5ecac70c7f6a3aaccc37994c2f0e51d048f8c4e78a3b819ad0bf2",
  "d4064181ea5a3a04f996b75e7fc416c4607abfc70de23d5cbe190e30d7a20bbe",
  "ecc73a8ce32a4c080f0b7d2bc4899fc8bc9117f2e29df35cba9393978835c159",
  "c8a85fcfffb94e1f9d26fc03a2252964a92a8a0d8d3852cecde1bf7d17d2cc4f",
  "a4192af6389546a1c60221e4ddfafee0f988ce8e1baa10c71e8fc7f1caf01226",
  "18b9b5c4db12abe741c053c24e81c891e0f70028ee31c41cb8cab667c6d4a5fe",
  "e0e5a4434703c7831a9c9a43924036c6a7d7202f7a0478024a9a37bf8160c39c",
  "5c839fc31865cd602c4c14b9323f78b7861ea41e5bd98c4ec1eb2691933f70eb",
  "c3d55202592642dea7fadd0a99f227290c37b5f4f1cbcef247812438cb6a6c40",
  "e540eb15f0c2b64302fc5deccce49f67d973842d28f34a6b62d24ecb9987388b",
  "297c52f7f6cb77f7e8375da191ed884ea985cbbf16476a97606581c14e750094",
]);

/** Every key the project has ever made alone for the rehearsal network. */
export const REFUSED_REHEARSAL_KEY_DIGESTS = Object.freeze([
  "836179b72ef1864c4aaaa3d0a4bec2f81578cab0fc7014eacd1f11528cca0274",
  "875a4dad4c4234216c7146bd47b729f8a748a1c72ca22e13932f3a12fe98f854",
  "333d88b8bdb0fa5bcfa184214790dd0cd810d340ea8a345788bba6e3cceeae72",
  "7136eab76b45b4b12c0a01b3c4e8c4ded2dc2ac0a85ebd89bcdd0ca5c8c9de4d",
  "da7a2540284dc625cabb4bb64b2dd5e3fd8ca6570c7be9cf553ba7ff48dfcac3",
  "d04e9bfc42c497d570ef27df87334c9d22f6a02d46dfb45ae38eeda9d6ee05b2",
]);
