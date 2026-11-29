/**
 * Shared logic for the HFC Document Collection Agent.
 *
 * Flow agreed with Hero FinCorp (call of 23 Oct 2026):
 *   PAN -> (simulated) validation and greeting -> Aadhaar -> RC -> checklist complete,
 *   with every document parked against the loan application (Opportunity) found by PAN.
 *
 * Aadhaar validation is simulated, as agreed. RC details are read from the file by the
 * HFC_RC_Extraction prompt template and written to the RC fields on the Opportunity.
 */
public with sharing class HFC_DocAgentService {

    public static final String PROMPT_TEMPLATE = 'HFC_RC_Extraction';
    public static final String AADHAAR_PREFIX = 'Aadhaar - ';
    public static final String RC_PREFIX = 'RC - ';
    private static final Pattern PAN_FORMAT = Pattern.compile('^[A-Z]{5}[0-9]{4}[A-Z]$');

    /** Lets tests supply the prompt template response (ConnectApi can't run in tests). */
    @TestVisible private static String mockPromptResponse;

    // ------------------------------------------------------------------ PAN

    public static String normalisePan(String pan) {
        return pan == null ? '' : pan.replaceAll('\\s', '').toUpperCase();
    }

    public static Boolean isValidPanFormat(String pan) {
        return PAN_FORMAT.matcher(normalisePan(pan)).matches();
    }

    public static Opportunity findByPan(String pan) {
        String p = normalisePan(pan);
        List<Opportunity> opps = [
            SELECT Id, Name, Account.Name, PAN_Number__c, Aadhaar_Status__c, RC_Status__c,
                   Document_Checklist_Status__c, StageName, Amount
            FROM Opportunity
            WHERE PAN_Number__c = :p
            ORDER BY IsClosed ASC, CreatedDate DESC
            LIMIT 1
        ];
        return opps.isEmpty() ? null : opps[0];
    }

    public static Opportunity load(Id opportunityId) {
        return [
            SELECT Id, Name, Account.Name, PAN_Number__c, Aadhaar_Status__c, RC_Status__c,
                   Document_Checklist_Status__c, RC_Owner_Name__c, RC_Registration_Number__c,
                   RC_Vehicle_Make__c, RC_Vehicle_Model__c, RC_Chassis_Number__c, RC_Engine_Number__c,
                   RC_Manufacture_Year__c, RC_Manufacture_Month__c
            FROM Opportunity WHERE Id = :opportunityId
        ];
    }

    // ------------------------------------------------------------------ checklist

    public static String checklistFor(String aadhaarStatus, String rcStatus) {
        if (aadhaarStatus == 'Verified' && rcStatus == 'Verified') return 'Complete';
        if (isBlankOrPending(aadhaarStatus) && isBlankOrPending(rcStatus)) return 'Pending';
        return 'In Progress';
    }

    /** The next document the agent should ask for, or null when the checklist is complete. */
    public static String nextDocument(String aadhaarStatus, String rcStatus) {
        if (aadhaarStatus != 'Verified') return 'Aadhaar';
        if (rcStatus != 'Verified') return 'RC';
        return null;
    }

    private static Boolean isBlankOrPending(String s) {
        return String.isBlank(s) || s == 'Pending';
    }

    // ------------------------------------------------------------------ files

    /**
     * Resolves the document to process. Uses the given ContentDocument if there is one
     * (linking it to the Opportunity if needed); otherwise the newest file on the
     * Opportunity that hasn't already been filed as Aadhaar or RC.
     */
    public static Id resolveDocument(Id opportunityId, String contentDocumentId) {
        if (String.isNotBlank(contentDocumentId)) {
            Id docId = Id.valueOf(contentDocumentId);
            Integer linked = [
                SELECT COUNT() FROM ContentDocumentLink
                WHERE ContentDocumentId = :docId AND LinkedEntityId = :opportunityId
            ];
            if (linked == 0) {
                insert new ContentDocumentLink(
                    ContentDocumentId = docId, LinkedEntityId = opportunityId,
                    ShareType = 'V', Visibility = 'AllUsers'
                );
            }
            return docId;
        }
        for (ContentDocumentLink l : [
            SELECT ContentDocumentId, ContentDocument.Title
            FROM ContentDocumentLink
            WHERE LinkedEntityId = :opportunityId
            ORDER BY ContentDocument.CreatedDate DESC
            LIMIT 50
        ]) {
            String title = l.ContentDocument.Title == null ? '' : l.ContentDocument.Title;
            if (!title.startsWith(AADHAAR_PREFIX) && !title.startsWith(RC_PREFIX)) {
                return l.ContentDocumentId;
            }
        }
        return null;
    }

    /** Renames the file so it's clearly filed against the application, e.g. "RC - ABCDE1234F". */
    public static String fileAs(Id contentDocumentId, String prefix, String pan) {
        ContentDocument d = [SELECT Id, Title FROM ContentDocument WHERE Id = :contentDocumentId];
        String title = prefix + (String.isBlank(pan) ? d.Title : pan);
        if (d.Title != title) {
            d.Title = title;
            update d;
        }
        return title;
    }

    // ------------------------------------------------------------------ RC extraction

    public class RcDetails {
        public Boolean isEligible = false;
        public String eligibilityReason;
        public String ownerName;
        public String registrationNumber;
        public String vehicleMake;
        public String vehicleModel;
        public String chassisNumber;
        public String engineNumber;
        public String manufactureYear;
        public String manufactureMonth;
        public String raw;
    }

    /** Runs the HFC_RC_Extraction prompt template on the file and returns the raw model output. */
    public static String runRcPrompt(Id contentDocumentId) {
        if (Test.isRunningTest()) return mockPromptResponse;

        ConnectApi.WrappedValue doc = new ConnectApi.WrappedValue();
        doc.value = new Map<String, String>{ 'id' => contentDocumentId };

        ConnectApi.EinsteinPromptTemplateGenerationsInput input = new ConnectApi.EinsteinPromptTemplateGenerationsInput();
        input.inputParams = new Map<String, ConnectApi.WrappedValue>{ 'Input:RC_Document' => doc };
        input.additionalConfig = new ConnectApi.EinsteinLlmAdditionalConfigInput();
        input.additionalConfig.applicationName = 'PromptBuilderPreview';
        input.isPreview = false;

        ConnectApi.EinsteinPromptTemplateGenerationsRepresentation out =
            ConnectApi.EinsteinLLM.generateMessagesForPromptTemplate(PROMPT_TEMPLATE, input);
        if (out == null || out.generations == null || out.generations.isEmpty()) {
            throw new DocAgentException('The RC extraction prompt returned no response.');
        }
        return out.generations[0].text;
    }

    /** Parses the template's JSON, tolerating code fences or text around the object. */
    public static RcDetails parseRc(String response) {
        RcDetails rc = new RcDetails();
        rc.raw = response;
        if (String.isBlank(response)) {
            rc.eligibilityReason = 'The extraction returned an empty response.';
            return rc;
        }
        Integer startIdx = response.indexOf('{');
        Integer endIdx = response.lastIndexOf('}');
        if (startIdx < 0 || endIdx <= startIdx) {
            rc.eligibilityReason = 'The extraction did not return JSON.';
            return rc;
        }
        Map<String, Object> m;
        try {
            m = (Map<String, Object>) JSON.deserializeUntyped(response.substring(startIdx, endIdx + 1));
        } catch (Exception e) {
            rc.eligibilityReason = 'The extraction returned invalid JSON.';
            return rc;
        }
        rc.isEligible = m.get('is_eligible') == true || String.valueOf(m.get('is_eligible')) == 'true';
        rc.eligibilityReason = str(m, 'eligibility_reason');
        rc.ownerName = str(m, 'owner_name');
        rc.registrationNumber = str(m, 'registration_number');
        rc.vehicleMake = str(m, 'vehicle_make');
        rc.vehicleModel = str(m, 'vehicle_model');
        rc.chassisNumber = str(m, 'chassis_number');
        rc.engineNumber = str(m, 'engine_number');
        rc.manufactureYear = str(m, 'manufacture_year');
        rc.manufactureMonth = str(m, 'manufacture_month');
        return rc;
    }

    private static String str(Map<String, Object> m, String key) {
        Object v = m.get(key);
        if (v == null) return null;
        String s = String.valueOf(v).trim();
        return (s == '' || s.equalsIgnoreCase('null')) ? null : s;
    }

    /** Writes the extracted values to the Opportunity, trimmed to each field's length. */
    public static void applyRc(Opportunity opp, RcDetails rc) {
        opp.RC_Owner_Name__c = fit(rc.ownerName, 255);
        opp.RC_Registration_Number__c = fit(rc.registrationNumber, 20);
        opp.RC_Vehicle_Make__c = fit(rc.vehicleMake, 100);
        opp.RC_Vehicle_Model__c = fit(rc.vehicleModel, 100);
        opp.RC_Chassis_Number__c = fit(rc.chassisNumber, 50);
        opp.RC_Engine_Number__c = fit(rc.engineNumber, 50);
        opp.RC_Manufacture_Year__c = fit(rc.manufactureYear, 10);
        opp.RC_Manufacture_Month__c = fit(rc.manufactureMonth, 20);
        opp.RC_Status__c = rc.isEligible ? 'Verified' : 'Rejected';
        opp.RC_Extracted_On__c = System.now();
        String notes = (rc.isEligible ? 'Eligible: ' : 'Not eligible: ')
            + (rc.eligibilityReason == null ? '' : rc.eligibilityReason)
            + '\n\nRaw extraction:\n' + (rc.raw == null ? '' : rc.raw);
        opp.RC_Extraction_Notes__c = fit(notes, 32768);
        opp.Document_Checklist_Status__c = checklistFor(opp.Aadhaar_Status__c, opp.RC_Status__c);
    }

    private static String fit(String s, Integer max) {
        return s == null ? null : s.left(max);
    }

    public class DocAgentException extends Exception {}
}
