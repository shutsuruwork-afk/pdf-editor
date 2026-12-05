// このファイルは scripts/cmap-data.ts が作る。手で直さない。
// 定義済みの CMap（表 116）と、文字集合の CID → Unicode。中身は使うときに読み込む（src/font/predefined.ts）。
// 元データ：Adobe の cmap-resources と mapping-resources-pdf（scripts/cmap-data.ts）。その告知：
//
// cmap-resources:
// Copyright 1990-2023 Adobe. All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are
// met:
//
// Redistributions of source code must retain the above copyright notice,
// this list of conditions and the following disclaimer.
//
// Redistributions in binary form must reproduce the above copyright
// notice, this list of conditions and the following disclaimer in the
// documentation and/or other materials provided with the distribution.
//
// Neither the name of Adobe nor the names of its contributors may be
// used to endorse or promote products derived from this software without
// specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
// "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
// LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
// A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
// HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
// SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
// LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
// DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
// THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
// (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
// OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
//
// mapping-resources-pdf:
// Copyright 1990-2019 Adobe. All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are
// met:
//
// Redistributions of source code must retain the above copyright notice,
// this list of conditions and the following disclaimer.
//
// Redistributions in binary form must reproduce the above copyright
// notice, this list of conditions and the following disclaimer in the
// documentation and/or other materials provided with the distribution.
//
// Neither the name of Adobe nor the names of its contributors may be
// used to endorse or promote products derived from this software without
// specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
// "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
// LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
// A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
// HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
// SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
// LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
// DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
// THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
// (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
// OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

import type { PredefinedCMapData, CollectionUnicodeData } from "../../predefined";

export const PREDEFINED_CMAPS: Readonly<Record<string, { readonly collection: string; readonly useCMap: string | null; readonly load: () => Promise<PredefinedCMapData> }>> = {
  "GB-EUC-H": { collection: "Adobe-GB1", useCMap: null, load: () => import("./GB-EUC-H").then((m) => m.CMAP) },
  "GB-EUC-V": { collection: "Adobe-GB1", useCMap: "GB-EUC-H", load: () => import("./GB-EUC-V").then((m) => m.CMAP) },
  "GBpc-EUC-H": { collection: "Adobe-GB1", useCMap: null, load: () => import("./GBpc-EUC-H").then((m) => m.CMAP) },
  "GBpc-EUC-V": { collection: "Adobe-GB1", useCMap: "GBpc-EUC-H", load: () => import("./GBpc-EUC-V").then((m) => m.CMAP) },
  "GBK-EUC-H": { collection: "Adobe-GB1", useCMap: null, load: () => import("./GBK-EUC-H").then((m) => m.CMAP) },
  "GBK-EUC-V": { collection: "Adobe-GB1", useCMap: "GBK-EUC-H", load: () => import("./GBK-EUC-V").then((m) => m.CMAP) },
  "GBKp-EUC-H": { collection: "Adobe-GB1", useCMap: null, load: () => import("./GBKp-EUC-H").then((m) => m.CMAP) },
  "GBKp-EUC-V": { collection: "Adobe-GB1", useCMap: "GBKp-EUC-H", load: () => import("./GBKp-EUC-V").then((m) => m.CMAP) },
  "GBK2K-H": { collection: "Adobe-GB1", useCMap: null, load: () => import("./GBK2K-H").then((m) => m.CMAP) },
  "GBK2K-V": { collection: "Adobe-GB1", useCMap: "GBK2K-H", load: () => import("./GBK2K-V").then((m) => m.CMAP) },
  "UniGB-UCS2-H": { collection: "Adobe-GB1", useCMap: null, load: () => import("./UniGB-UCS2-H").then((m) => m.CMAP) },
  "UniGB-UCS2-V": { collection: "Adobe-GB1", useCMap: "UniGB-UCS2-H", load: () => import("./UniGB-UCS2-V").then((m) => m.CMAP) },
  "UniGB-UTF16-H": { collection: "Adobe-GB1", useCMap: null, load: () => import("./UniGB-UTF16-H").then((m) => m.CMAP) },
  "UniGB-UTF16-V": { collection: "Adobe-GB1", useCMap: "UniGB-UTF16-H", load: () => import("./UniGB-UTF16-V").then((m) => m.CMAP) },
  "B5pc-H": { collection: "Adobe-CNS1", useCMap: null, load: () => import("./B5pc-H").then((m) => m.CMAP) },
  "B5pc-V": { collection: "Adobe-CNS1", useCMap: "B5pc-H", load: () => import("./B5pc-V").then((m) => m.CMAP) },
  "HKscs-B5-H": { collection: "Adobe-CNS1", useCMap: null, load: () => import("./HKscs-B5-H").then((m) => m.CMAP) },
  "HKscs-B5-V": { collection: "Adobe-CNS1", useCMap: "HKscs-B5-H", load: () => import("./HKscs-B5-V").then((m) => m.CMAP) },
  "ETen-B5-H": { collection: "Adobe-CNS1", useCMap: null, load: () => import("./ETen-B5-H").then((m) => m.CMAP) },
  "ETen-B5-V": { collection: "Adobe-CNS1", useCMap: "ETen-B5-H", load: () => import("./ETen-B5-V").then((m) => m.CMAP) },
  "ETenms-B5-H": { collection: "Adobe-CNS1", useCMap: "ETen-B5-H", load: () => import("./ETenms-B5-H").then((m) => m.CMAP) },
  "ETenms-B5-V": { collection: "Adobe-CNS1", useCMap: "ETenms-B5-H", load: () => import("./ETenms-B5-V").then((m) => m.CMAP) },
  "CNS-EUC-H": { collection: "Adobe-CNS1", useCMap: null, load: () => import("./CNS-EUC-H").then((m) => m.CMAP) },
  "CNS-EUC-V": { collection: "Adobe-CNS1", useCMap: null, load: () => import("./CNS-EUC-V").then((m) => m.CMAP) },
  "UniCNS-UCS2-H": { collection: "Adobe-CNS1", useCMap: null, load: () => import("./UniCNS-UCS2-H").then((m) => m.CMAP) },
  "UniCNS-UCS2-V": { collection: "Adobe-CNS1", useCMap: "UniCNS-UCS2-H", load: () => import("./UniCNS-UCS2-V").then((m) => m.CMAP) },
  "UniCNS-UTF16-H": { collection: "Adobe-CNS1", useCMap: null, load: () => import("./UniCNS-UTF16-H").then((m) => m.CMAP) },
  "UniCNS-UTF16-V": { collection: "Adobe-CNS1", useCMap: "UniCNS-UTF16-H", load: () => import("./UniCNS-UTF16-V").then((m) => m.CMAP) },
  "83pv-RKSJ-H": { collection: "Adobe-Japan1", useCMap: null, load: () => import("./83pv-RKSJ-H").then((m) => m.CMAP) },
  "90ms-RKSJ-H": { collection: "Adobe-Japan1", useCMap: null, load: () => import("./90ms-RKSJ-H").then((m) => m.CMAP) },
  "90ms-RKSJ-V": { collection: "Adobe-Japan1", useCMap: "90ms-RKSJ-H", load: () => import("./90ms-RKSJ-V").then((m) => m.CMAP) },
  "90msp-RKSJ-H": { collection: "Adobe-Japan1", useCMap: null, load: () => import("./90msp-RKSJ-H").then((m) => m.CMAP) },
  "90msp-RKSJ-V": { collection: "Adobe-Japan1", useCMap: "90msp-RKSJ-H", load: () => import("./90msp-RKSJ-V").then((m) => m.CMAP) },
  "90pv-RKSJ-H": { collection: "Adobe-Japan1", useCMap: null, load: () => import("./90pv-RKSJ-H").then((m) => m.CMAP) },
  "Add-RKSJ-H": { collection: "Adobe-Japan1", useCMap: null, load: () => import("./Add-RKSJ-H").then((m) => m.CMAP) },
  "Add-RKSJ-V": { collection: "Adobe-Japan1", useCMap: "Add-RKSJ-H", load: () => import("./Add-RKSJ-V").then((m) => m.CMAP) },
  "EUC-H": { collection: "Adobe-Japan1", useCMap: null, load: () => import("./EUC-H").then((m) => m.CMAP) },
  "EUC-V": { collection: "Adobe-Japan1", useCMap: "EUC-H", load: () => import("./EUC-V").then((m) => m.CMAP) },
  "Ext-RKSJ-H": { collection: "Adobe-Japan1", useCMap: null, load: () => import("./Ext-RKSJ-H").then((m) => m.CMAP) },
  "Ext-RKSJ-V": { collection: "Adobe-Japan1", useCMap: "Ext-RKSJ-H", load: () => import("./Ext-RKSJ-V").then((m) => m.CMAP) },
  "H": { collection: "Adobe-Japan1", useCMap: null, load: () => import("./H").then((m) => m.CMAP) },
  "V": { collection: "Adobe-Japan1", useCMap: "H", load: () => import("./V").then((m) => m.CMAP) },
  "UniJIS-UCS2-H": { collection: "Adobe-Japan1", useCMap: null, load: () => import("./UniJIS-UCS2-H").then((m) => m.CMAP) },
  "UniJIS-UCS2-V": { collection: "Adobe-Japan1", useCMap: "UniJIS-UCS2-H", load: () => import("./UniJIS-UCS2-V").then((m) => m.CMAP) },
  "UniJIS-UCS2-HW-H": { collection: "Adobe-Japan1", useCMap: "UniJIS-UCS2-H", load: () => import("./UniJIS-UCS2-HW-H").then((m) => m.CMAP) },
  "UniJIS-UCS2-HW-V": { collection: "Adobe-Japan1", useCMap: "UniJIS-UCS2-H", load: () => import("./UniJIS-UCS2-HW-V").then((m) => m.CMAP) },
  "UniJIS-UTF16-H": { collection: "Adobe-Japan1", useCMap: null, load: () => import("./UniJIS-UTF16-H").then((m) => m.CMAP) },
  "UniJIS-UTF16-V": { collection: "Adobe-Japan1", useCMap: "UniJIS-UTF16-H", load: () => import("./UniJIS-UTF16-V").then((m) => m.CMAP) },
  "KSC-EUC-H": { collection: "Adobe-Korea1", useCMap: null, load: () => import("./KSC-EUC-H").then((m) => m.CMAP) },
  "KSC-EUC-V": { collection: "Adobe-Korea1", useCMap: "KSC-EUC-H", load: () => import("./KSC-EUC-V").then((m) => m.CMAP) },
  "KSCms-UHC-H": { collection: "Adobe-Korea1", useCMap: null, load: () => import("./KSCms-UHC-H").then((m) => m.CMAP) },
  "KSCms-UHC-V": { collection: "Adobe-Korea1", useCMap: "KSCms-UHC-H", load: () => import("./KSCms-UHC-V").then((m) => m.CMAP) },
  "KSCms-UHC-HW-H": { collection: "Adobe-Korea1", useCMap: null, load: () => import("./KSCms-UHC-HW-H").then((m) => m.CMAP) },
  "KSCms-UHC-HW-V": { collection: "Adobe-Korea1", useCMap: "KSCms-UHC-HW-H", load: () => import("./KSCms-UHC-HW-V").then((m) => m.CMAP) },
  "KSCpc-EUC-H": { collection: "Adobe-Korea1", useCMap: null, load: () => import("./KSCpc-EUC-H").then((m) => m.CMAP) },
  "UniKS-UCS2-H": { collection: "Adobe-Korea1", useCMap: null, load: () => import("./UniKS-UCS2-H").then((m) => m.CMAP) },
  "UniKS-UCS2-V": { collection: "Adobe-Korea1", useCMap: "UniKS-UCS2-H", load: () => import("./UniKS-UCS2-V").then((m) => m.CMAP) },
  "UniKS-UTF16-H": { collection: "Adobe-Korea1", useCMap: null, load: () => import("./UniKS-UTF16-H").then((m) => m.CMAP) },
  "UniKS-UTF16-V": { collection: "Adobe-Korea1", useCMap: "UniKS-UTF16-H", load: () => import("./UniKS-UTF16-V").then((m) => m.CMAP) },
};

export const COLLECTION_UNICODE: Readonly<Record<string, () => Promise<CollectionUnicodeData>>> = {
  "Adobe-GB1": () => import("./Adobe-GB1-UCS2").then((m) => m.UCS2),
  "Adobe-CNS1": () => import("./Adobe-CNS1-UCS2").then((m) => m.UCS2),
  "Adobe-Japan1": () => import("./Adobe-Japan1-UCS2").then((m) => m.UCS2),
  "Adobe-Korea1": () => import("./Adobe-Korea1-UCS2").then((m) => m.UCS2),
};
